/** Requests that Flywheel sends outside a conversation keep the messages that no conversation holds, so each one
 *  rebuilds and verifies from the store (ARCH-CONTEXT-007). Every case runs the real sender, runner, and store over a
 *  fake model. */
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { renderSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import type { ProviderStreamEvent, ToolDef } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import { reconstructProviderRequestPrompt } from "../../../../../src/orchestration/agent-runtime/loop/provider-request-audit-reconstruction.js"
import { generateSessionTitle } from "../../../../../src/orchestration/agent-runtime/session-title-generation.js"
import { joinSystemPromptParts } from "../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js"
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { learningChatHost } from "../../../../../src/orchestration/modules/learning/review/chat-review.js"
import { sideQuestionHost } from "../../../../../src/orchestration/modules/side-question/host.js"
import { readConversationPromptBaseline } from "../../../../../src/orchestration/session/conversation-records/conversation-prompt-baseline.js"
import { loadProviderRequestAuditFromEvents } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-projection.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { testAuth, titleRoots } from "../../../../fixtures/session-title-fixtures.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { roleCapture } from "../../../../helpers/role-capture.js"
import { createStoredChatSession, createTestChatSessionDeps } from "../../chat/_chat-session-agent-runtime-fixtures.js"
import { asModelClient, fakeAttempt } from "../_model-client.js"

const temporaryDirectory = temporaryDirectories()
const CHAT_MODEL = "chat-model"
const say = (text: string): ProviderStreamEvent[] => [{ kind: "text_delta", text, blockKey: "b0" }, { kind: "done", stopReason: "end_turn" }]
const call = (id: string, name: string, input: { [key: string]: unknown }): ProviderStreamEvent[] => [{ kind: "tool_use", toolCall: { id, name, input } }, { kind: "done", stopReason: "tool_use" }]

/** The fields of a tool that every provider sends. */
const toolAsSent = ({ name, description, input_schema }: Pick<ToolDef, "name" | "description" | "input_schema">) => ({ name, description, input_schema })

/** A model that answers its requests with `answers` in turn, the messages that it received, and the instructions that came with them. */
function fakeModel(answers: ProviderStreamEvent[][]) {
  const received: ConversationMessage[][] = []
  const instructions: { systemPrompt: string; tools: string }[] = []
  const client = async (model: string) => asModelClient({
    // The check of a new skill sends every bundled skill, and one byte counts as one token before it is sent.
    ...fakeAttempt("openai_api", model), contextLimit: 2_000_000,
    async *streamWithTools(options) {
      received.push([...options.messages])
      instructions.push({ systemPrompt: renderSystemPrompt(options.systemPrompt), tools: JSON.stringify(options.tools.map(toolAsSent)) })
      yield* answers[received.length - 1] ?? say("done")
    },
  })
  return { client, received, instructions }
}

/** Rebuilds every request that `aggregateId` recorded, in the order that they were sent. */
async function rebuild(store: LocalSqliteEventStore, aggregateId: string) {
  const sessionEvents = store.read({ aggregateId })
  const requests = []
  for (const entry of loadProviderRequestAuditFromEvents(sessionEvents)) {
    const result = await reconstructProviderRequestPrompt({ entry, store, sessionEvents })
    if (result.kind !== "reconstructed") throw new Error(result.detail)
    requests.push({ purpose: entry.prompt?.requestPurpose, parts: entry.prompt?.messageParts ?? [], verified: result.verified, messages: result.messages, systemPrompt: result.systemPrompt, tools: result.tools })
  }
  return requests
}

/** The kinds of the parts of a request, with the range of each part that something else holds. */
const outline = (parts: Awaited<ReturnType<typeof rebuild>>[number]["parts"]) =>
  parts.map((part) => part.type === "message_reference" ? "own" : `${part.type}[${part.start}+${part.count}]`)

/** A chat whose conversation the store holds, over a fake model that also serves its reviews and side questions. */
async function storedChat(seed: readonly ConversationMessage[], answers: ProviderStreamEvent[][], reviewModel = CHAT_MODEL) {
  const directories = testDirectories(temporaryDirectory("flywheel-own-requests-"))
  const sessionId = "own-requests"
  const conversationId = "own-conversation"
  const dbFile = join(directories.projectRoot, "flywheel.sqlite")
  const store = createSqliteEventStore(dbFile)
  const reader = asAsyncEventReadSurface(store)
  const writer = asAsyncEventWriter(store)
  const { client, received, instructions } = fakeModel(answers)
  const capture = async () => ({ ...roleCapture([CHAT_MODEL, reviewModel]), admit: () => ({ createLLMClient: client, createAgent }) })
  const createAgent = (options: AgentOptions) => newTestRunner({ ...options, agentsMd: "", memorySnapshot: null, resolveEnvSnapshot: undefined }, client, undefined, capture)
  const { infra } = createTestChatSessionDeps({ sessionId, createAgent })
  const { chat, parked } = await createStoredChatSession({
    sessionId, conversationId, projectRoot: directories.projectRoot, reader, writer,
    seed: async (tree) => { for (const message of seed) await tree.appendMessage(message) },
    overrides: {
      ...directories, createAgent, captureProviderConnection: capture,
      infra: { ...infra, eventStore: reader, projectionReader: reader, sessionEventWriter: { ...createSessionFactWriter({ sessionId, writer }), flush: async () => ({ kind: "drained", acked: [] }) } },
      resolveRoles: async () => new Map([
        ["chat", { roleId: "chat", model: CHAT_MODEL, effort: "high" }],
        ["learning-review", { roleId: "learning-review", model: reviewModel, effort: "high" }],
      ]),
      reviewConfig: { memory: { review_interval_turns: 0 }, skills: { notifications: "off", review_interval_iterations: 0, stale_after_days: 30, archive_after_days: 90 } },
    },
  })
  return {
    chat, parked, store, received, instructions, dbFile,
    requests: () => rebuild(store, `session:${sessionId}`),
    facts: () => JSON.stringify(store.read({ aggregateId: `session:${sessionId}` })),
    async review() {
      const learning = chat.chatModuleHosts.get(learningChatHost)
      expect(learning?.review?.()).toBe(true)
      await learning?.dispose?.()
    },
    /** One curation of a project memory that holds `entry`. */
    async curate(entry: string) {
      const memory = join(directories.projectRoot, ".flywheel", "memory")
      mkdirSync(memory, { recursive: true })
      writeFileSync(join(memory, "MEMORY.json"), JSON.stringify({ version: 1, entries: [{ content: entry, protected: false }] }))
      expect(await chat.chatModuleHosts.get(learningChatHost)?.curateMemory()).toMatchObject({ kind: "recorded", proposal: { result: { kind: "proposed" } } })
    },
    async close() { await chat.dispose(); store.close() },
  }
}

const HISTORY: readonly ConversationMessage[] = [
  { kind: "user", content: "What does this picture show?", origin: "human" },
  { kind: "assistant", content: [{ type: "tool_use", id: "look", name: "read", input: { path: "shot.png" } }] },
  { kind: "toolResult", toolUseId: "look", content: [{ type: "text", text: "a picture" }, { type: "image", mediaType: "image/png", data: "aGVsbG8=" }] },
  { kind: "assistant", content: "A greeting." },
]

test("a title keeps its messages once, and its correction adds only what is new", async () => {
  const store = createSqliteEventStore(join(temporaryDirectory("flywheel-own-title-"), "flywheel.sqlite"))
  try {
    const { client, received } = fakeModel([say("TITLE: No short line"), say("TITLE: Fix the cache\nSHORT: Cache")])
    const titled = Promise.withResolvers<void>()
    const owner = { kind: "workflow", workflowId: "titled-workflow" } as const
    const generation = generateSessionTitle("Fix the stale cache, my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz", ({ short }) => { if (short === "Cache") titled.resolve() }, {
      createRunner: (options) => newTestRunner(options, client), auth: testAuth, ...titleRoots, model: CHAT_MODEL,
      accounting: { owner, writer: createSessionFactWriter({ owner, writer: asAsyncEventWriter(store) }), reader: asAsyncEventReadSurface(store) },
    })
    await titled.promise
    await generation.abort()

    const requests = await rebuild(store, "workflow:titled-workflow")
    expect(requests.map(({ purpose, verified }) => ({ purpose, verified }))).toEqual([{ purpose: "session-title", verified: true }, { purpose: "session-title", verified: true }])
    expect(requests.map(({ messages }) => messages)).toEqual(received)
    const [first = [], second = []] = requests.map(({ parts }) => outline(parts))
    expect(new Set(first)).toEqual(new Set(["own"]))
    expect(second).toEqual([`request_messages[0+${first.length}]`, "own", "own"])
    expect(JSON.stringify(requests)).toContain("Fix the stale cache")
    expect(JSON.stringify(requests)).not.toContain("sk-ant-api03")
  } finally {
    store.close()
  }
})

test("each request of a review names the conversation or the request before it, and keeps only what it adds", async () => {
  // A review sends at most 16 requests and then one that asks for its last words, which another part of the loop builds.
  const fixture = await storedChat(HISTORY, [
    ...Array.from({ length: 16 }, (_, index) => call(`list-${index}`, "skill_manage", { action: "list" })), say("Nothing to save."),
  ])
  try {
    await fixture.review()
    const requests = await fixture.requests()
    expect(requests.map(({ purpose, verified }) => ({ purpose, verified }))).toEqual(Array.from({ length: 17 }, () => ({ purpose: "learning-review", verified: true })))
    expect(requests.map(({ messages }) => messages)).toEqual(fixture.received)
    const [first = [], ...later] = requests.map(({ parts }) => outline(parts))
    expect(first[0]).toBe("conversation_messages[0+4]")
    expect(new Set(first.slice(1))).toEqual(new Set(["own"]))
    // Each later request adds the answer before it and that answer's result, and the last one also its instruction.
    expect(later).toEqual(later.map((_, index) => [`request_messages[0+${requests[index]?.messages.length}]`, "own", "own", ...(index === 15 ? ["own"] : [])]))
    // The facts name content and hold none of it.
    expect(fixture.facts()).not.toContain("Nothing to save.")
    expect(fixture.facts()).not.toContain("A greeting.")
  } finally {
    await fixture.close()
  }
})

test("requests that name shared prompt text rebuild the bytes of the prompt and the tools that the model received", async () => {
  const fixture = await storedChat(HISTORY, [say("Again."), say("Nothing to save.")])
  try {
    await fixture.chat.send("And now?")
    await fixture.parked(1)
    await fixture.review()
    using db = new Database(fixture.dbFile, { readonly: true })
    expect(db.query("select distinct type, version from event where type in ('conversation.prompt.fixed', 'prompt.assembled', 'tool_surface.selected') order by type").all()).toEqual([
      { type: "conversation.prompt.fixed", version: 2 }, { type: "prompt.assembled", version: 6 }, { type: "tool_surface.selected", version: 6 },
    ])
    const requests = await fixture.requests()
    expect(requests.map(({ purpose, verified }) => ({ purpose, verified }))).toEqual([{ purpose: undefined, verified: true }, { purpose: "learning-review", verified: true }])
    expect(requests.map(({ systemPrompt }) => systemPrompt)).toEqual(fixture.instructions.map(({ systemPrompt }) => systemPrompt))
    // The order of the fields of a tool is part of the bytes.
    expect(requests.map(({ tools }) => JSON.stringify(tools.map(toolAsSent)))).toEqual(fixture.instructions.map(({ tools }) => tools))
    // A restart sends the recorded prompt again.
    const fixed = await readConversationPromptBaseline(asAsyncEventReadSurface(fixture.store), { kind: "session", sessionId: "own-requests" }, "own-conversation")
    expect(renderSystemPrompt(joinSystemPromptParts(fixed?.parts ?? []))).toBe(fixture.instructions[0]?.systemPrompt ?? "")
  } finally {
    await fixture.close()
  }
})

test("a review on another model keeps its digest and names the conversation for the messages that it sends whole", async () => {
  const older: ConversationMessage[] = Array.from({ length: 24 }, (_, index) => index % 2 === 0 ? { kind: "user", content: `question ${index}` } : { kind: "assistant", content: `answer ${index}` })
  const fixture = await storedChat([...older, ...HISTORY], [say("Nothing to save.")], "review-model")
  try {
    await fixture.review()
    const [request] = await fixture.requests()
    expect(request).toMatchObject({ purpose: "learning-review", verified: true, messages: fixture.received[0] })
    expect(outline(request?.parts ?? []).slice(0, 3)).toEqual(["own", "conversation_messages[4+24]", "own"])
    expect(request?.messages[0]).toMatchObject({ content: expect.stringContaining("Earlier conversation digest") })
  } finally {
    await fixture.close()
  }
})

test("the check of a new skill and a memory curation keep every message that they send", async () => {
  const skill = { action: "save", name: "cache-repair", description: "Use when a cache serves stale entries.", body: "# Cache repair\n\n1. Find the entry.\n2. Delete it." }
  const fixture = await storedChat(HISTORY, [
    call("save-1", "skill_manage", skill), say('{"outcome":"independent"}'), say("Saved one skill."), say('{"operations":[]}'),
  ])
  try {
    await fixture.review()
    await fixture.curate("Run the unit tests before a push.")
    const requests = await fixture.requests()
    expect(requests.map(({ purpose, verified }) => ({ purpose, verified }))).toEqual(Array.from({ length: 4 }, () => ({ purpose: "learning-review", verified: true })))
    expect(requests.map(({ messages }) => messages)).toEqual(fixture.received)
    const [, check, , curation] = requests
    for (const [request, content] of [[check, "Find the entry."], [curation, "Run the unit tests before a push."]] as const) {
      expect(new Set(outline(request?.parts ?? []))).toEqual(new Set(["own"]))
      expect(JSON.stringify(request?.messages)).toContain(content)
    }
  } finally {
    await fixture.close()
  }
})

test("a side question names the conversation that it quotes and keeps the open turn, the exchange, and the question", async () => {
  const fixture = await storedChat(HISTORY, [say("It is sk-ant-api03-abcdefghijklmnopqrstuvwxyz."), say("Yes.")])
  try {
    const host = fixture.chat.chatModuleHosts.get(sideQuestionHost)
    await host?.ask("What was the greeting?")
    await host?.settled()
    await host?.ask("Are you sure?")
    await host?.settled()
    const requests = await fixture.requests()
    expect(requests.map(({ purpose, verified }) => ({ purpose, verified }))).toEqual([{ purpose: "side-call", verified: true }, { purpose: "side-call", verified: true }])
    expect(requests.map(({ messages }) => messages)).toEqual(fixture.received)
    for (const { parts } of requests) {
      expect(parts[0]).toMatchObject({ type: "conversation_messages", conversationId: "own-conversation", projection: "context-only", start: 0, count: 4 })
      expect(new Set(outline(parts.slice(1)))).toEqual(new Set(["own"]))
    }
    // The second request replays the first exchange, whose answer is produced content.
    expect(JSON.stringify(requests[1])).toContain("What was the greeting?")
    expect(JSON.stringify(requests[1])).not.toContain("sk-ant-api03")
  } finally {
    await fixture.close()
  }
})

test("a request whose source is gone fails and names the source", async () => {
  const fixture = await storedChat(HISTORY, [call("list-1", "skill_manage", { action: "list" }), say("Nothing to save.")])
  try {
    await fixture.review()
    const sessionEvents = fixture.store.read({ aggregateId: "session:own-requests" })
    const second = loadProviderRequestAuditFromEvents(sessionEvents).at(-1)
    if (!second) throw new Error("the review recorded no request")
    const without = (change: (parts: string) => string) => sessionEvents.map((event) => event.type === "prompt.assembled" ? { ...event, payload: JSON.parse(change(JSON.stringify(event.payload))) } : event)
    const rebuiltFrom = (events: typeof sessionEvents) => reconstructProviderRequestPrompt({ entry: second, store: fixture.store, sessionEvents: events })
    await expect(rebuiltFrom(without((json) => json.replace(/"leafEntryId":"[^"]+"/, '"leafEntryId":"gone"')))).rejects.toThrow("conversation own-conversation has no entry gone")
    await expect(rebuiltFrom(without((json) => json.replaceAll(/"root":"[^"]+"/g, `"root":"${"0".repeat(64)}"`)))).rejects.toThrow(`session content tree ${"0".repeat(64)} is missing`)
    await expect(rebuiltFrom(without((json) => json.replace(/("type":"conversation_messages".*?"count":)4/, "$19")))).rejects.toThrow(/holds 4 messages, but provider request \S+ continues from message 9/)
  } finally {
    await fixture.close()
  }
})
