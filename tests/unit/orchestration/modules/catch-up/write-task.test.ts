import { expect, test } from "bun:test"
import { join } from "node:path"
import { NO_MODULE_SERVICES } from "../../../../../src/infra/definitions/modules/module-service.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import type { StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { renderSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { createProjectTasks } from "../../../../../src/orchestration/app-service/executor/project-tasks.js"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { decodeWriteAnswer, WRITE_CATCH_UP_TASK } from "../../../../../src/orchestration/modules/catch-up/write-request.js"
import { buildSessionCreatedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { fixedAvailability } from "../../../../helpers/project-definitions.js"
import { roleCapture } from "../../../../helpers/role-capture.js"
import { asModelClient } from "../../agent-runtime/_model-client.js"

const temporary = temporaryDirectories()
const MODEL = "gpt-6-luna"
const EVIDENCE = "The person's last message before leaving:\nShip the list."

/** A project whose executor runs the real task over the real agent runner and a real store. */
function project(served: readonly string[]) {
  const projectRoot = temporary("catch-up-task-")
  const store = createSqliteEventStore(join(projectRoot, "flywheel.sqlite"))
  store.append(prepareSessionFactAppend("chat", buildSessionCreatedFact({
    label: "List", lastUpdated: "2027-01-01T08:00:00.000Z", lifecycleState: "inactive", executionCwd: projectRoot, conversationId: "conv-chat", kind: "chat", command: "chat",
  })))
  const requests: StreamOptions[] = []
  const runs: AgentOptions[] = []
  const profiles: (string | undefined)[] = []
  // The production factory gives each runner the usage account of its profile.
  const usageProfile: NonNullable<AgentOptions["usageProfile"]> = {
    profileId: "default", authorityIncarnation: "one",
    acquireAuthority: async (profileId) => ({ profileId, authorityIncarnation: "one", append: async () => ({ kind: "appended" }), release: async () => {} }),
  }
  const client = async (model: string) => asModelClient({
    accessProviderCandidate: { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" }, credentialLineage: "00000000-0000-4000-8000-000000000002",
    accessProvider: "openai_api", modelFamily: "openai", model, contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: true,
    priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
    async *streamWithTools(options) {
      requests.push(options)
      yield { kind: "text_delta", text: "The list is live.", blockKey: "b0" }
      yield { kind: "usage", final: true, inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0, reasoningTokens: 0 }
      yield { kind: "done", stopReason: "end_turn" }
    },
  })
  const capture = async () => ({
    ...roleCapture(served, { "catch-up-summary": { model: MODEL, effort: "low" } }),
    admit: () => ({ createLLMClient: client, createAgent: () => { throw new Error("This capture constructs clients only") } }),
  })
  const tasks = createProjectTasks(composeFirstPartyModules, {
    directories: testDirectories(projectRoot),
    reload: async () => { throw new Error("A catch-up reads no guidance") },
    context: () => ({ availability: fixedAvailability(), disabledPromptSections: [], services: NO_MODULE_SERVICES }),
    launcher: { spawnOwned: async () => { throw new Error("A catch-up starts no process") } },
    accounting: { reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) },
    models: async (_signal, sessionId) => {
      profiles.push(sessionId)
      return { createAgent: (options) => { runs.push(options); return newTestRunner({ ...options, usageProfile }, client, undefined, capture) }, captureProviderConnection: capture, moduleSelection: composeFirstPartyModules }
    },
  })
  return {
    store, requests, runs, profiles,
    write: async () => decodeWriteAnswer(await tasks.run({ module: "catch-up", task: WRITE_CATCH_UP_TASK, input: { sessionId: "chat", evidence: EVIDENCE } }, new AbortController().signal)),
  }
}

test("asks the role of the session once, with the evidence alone, and charges the session", async () => {
  const { store, requests, runs, profiles, write } = project([MODEL])
  try {
    expect(await write()).toEqual({ kind: "answered", text: "The list is live." })
    expect(profiles).toEqual(["chat"])
    expect(requests).toHaveLength(1)
    expect(runs[0]?.maxLLMCalls).toBe(1)
    expect(requests[0]?.messages.map(({ content }) => content)).toEqual([EVIDENCE, expect.stringContaining("Every tool call is refused; answer in text.")])
    expect(renderSystemPrompt(requests[0]!.systemPrompt)).toStartWith("You write a catch-up for a person who returns to a coding session.")
    const facts = store.read({ sessionId: "chat" })
    const requested = facts.filter(({ type }) => type === "model.requested")
    expect(requested).toHaveLength(1)
    expect(requested[0]).toMatchObject({ aggregateId: "session:chat", payload: { model: MODEL } })
    expect(facts.filter(({ type }) => type === "model.usage.measured").map(({ aggregateId, payload }) => [aggregateId, payload])).toEqual([["session:chat", expect.objectContaining({ requestPurpose: "catch-up-summary" })]])
    // No conversation holds the evidence or the answer.
    expect(store.read({}).filter(({ type, aggregateId }) => type.startsWith("chat.") || aggregateId.startsWith("conversation:"))).toEqual([])
  } finally {
    store.close()
  }
})

test("fails without a request when no account serves the role", async () => {
  const { store, requests, write } = project([])
  try {
    expect(await write()).toMatchObject({ kind: "failed" })
    expect(requests).toEqual([])
  } finally {
    store.close()
  }
})
