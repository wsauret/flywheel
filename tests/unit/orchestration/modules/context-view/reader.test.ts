/** The view of what a chat sends is the recorded request, split into parts (PI-INTERACTION-253, ARCH-CONTEXT-052).
 *  Every case runs the real chat, runner, audit, and store over a fake model that keeps what it received. */
import { expect, test } from "bun:test"
import { join } from "node:path"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { createEventStoreWriterLane } from "../../../../../src/infra/substrate/store/event-store-writer-lane.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type EventStoreAppend, type FactQuery, type LocalSqliteEventStore, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { tokenCountingPolicy } from "../../../../../src/orchestration/agent-runtime/compaction/token-counter.js"
import { transportHistory } from "../../../../../src/orchestration/agent-runtime/llm/history/provider-history.js"
import { renderSystemPrompt, SYSTEM_PROMPT_SEPARATOR } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { OPENAI_RESPONSES_TOOL_PRESENTATION } from "../../../../../src/orchestration/agent-runtime/llm/provider-description.js"
import { FUNCTION_TOOL_PRESENTATION, type ProviderStreamEvent, type StreamOptions, type ToolPresentation } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { createContextViewReader } from "../../../../../src/orchestration/modules/context-view/reader.js"
import { requestParts } from "../../../../../src/orchestration/modules/context-view/request-parts.js"
import { sideQuestionHost } from "../../../../../src/orchestration/modules/side-question/host.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { contextGroupTokens, contextMoved, contextPartNotes, contextShare, type ContextPart, type ContextRequest } from "../../../../../src/protocol/modules/context-view.js"
import { newTestRunner } from "../../../../helpers/agent-runner.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { conversationTierEntry } from "../../../../helpers/hosted-engine-text.js"
import { roleCapture } from "../../../../helpers/role-capture.js"
import { createStoredChatSession, createTestChatSessionDeps } from "../../chat/_chat-session-agent-runtime-fixtures.js"
import { asModelClient, fakeAttempt } from "../../agent-runtime/_model-client.js"

const temporaryDirectory = temporaryDirectories()
const MODEL = "gpt-5.5"
const SESSION = "context-chat"
const SECRET = `sk-ant-api03-${"a".repeat(40)}`
/** What the record of a request states about its prompt, for a case that splits a request without a chat. */
const ASSEMBLED = { promptKind: "subagent", messageCount: 2, estimatedContextTokens: 40, attemptStaticTokens: 20, contextWindow: 100_000, promptSha256: "", systemPromptHash: "", toolSurfaceHash: "" }
const say = (text: string): ProviderStreamEvent[] => [{ kind: "text_delta", text, blockKey: "b0" }, { kind: "done", stopReason: "end_turn" }]

/** A chat over a real store and a model that keeps each request that it received. */
async function chatOver(seed: readonly ConversationMessage[] = [], toolPresentation: ToolPresentation = FUNCTION_TOOL_PRESENTATION, agentsMd = "Always answer in rhyme.") {
  const directories = testDirectories(temporaryDirectory("flywheel-context-view-"))
  const store = createSqliteEventStore(join(directories.projectRoot, "flywheel.sqlite"))
  const reader = asAsyncEventReadSurface(store)
  const writer = asAsyncEventWriter(store)
  const lane = createEventStoreWriterLane(store)
  const received: Pick<StreamOptions, "systemPrompt" | "messages" | "tools" | "labelPersonMessage">[] = []
  const client = async (model: string) => asModelClient({
    ...fakeAttempt("openai_api", model), contextLimit: 400_000, toolPresentation,
    async *streamWithTools(options) {
      received.push({ labelPersonMessage: options.labelPersonMessage, systemPrompt: options.systemPrompt, messages: [...options.messages], tools: options.tools })
      await options.onDispatch?.()
      const last = options.messages.at(-1)
      if (last?.kind === "user" && typeof last.content === "string" && last.content.includes("<context_window_reminder>")) {
        yield { kind: "tool_use", toolCall: { id: `save-${received.length}`, name: "checkpoint_replace", input: { section: "currentState", value: "Saved." } } }
        yield { kind: "done", stopReason: "tool_use" }
        return
      }
      yield* say(`answer ${received.length}`)
    },
  })
  const capture = async () => ({ ...roleCapture([MODEL]), admit: () => ({ createLLMClient: client, createAgent }) })
  const createAgent = (options: AgentOptions) => newTestRunner({ ...options, agentsMd, memorySnapshot: null, resolveEnvSnapshot: undefined }, client, undefined, capture)
  const { infra } = createTestChatSessionDeps({ sessionId: SESSION, createAgent })
  const { chat } = await createStoredChatSession({
    sessionId: SESSION, conversationId: "context-conversation", projectRoot: directories.projectRoot, reader, writer,
    seed: async (tree) => { for (const message of seed) await tree.appendMessage(message) },
    overrides: {
      ...directories, createAgent, captureProviderConnection: capture,
      infra: { ...infra, eventStore: reader, projectionReader: reader, sessionEventWriter: createSessionFactWriter({ sessionId: SESSION, writer, lane: lane.lease({ kind: "session", sessionId: SESSION }) }) },
      resolveRoles: async () => new Map([["chat", { roleId: "chat", model: MODEL, effort: "high" }]]),
    },
  })
  let turns = 0
  return {
    chat, store, received, view: createContextViewReader(store),
    async send(message: string) {
      expect(await chat.send(message)).toBe("accepted")
      turns += 1
      const ended = () => store.read({ aggregateId: `session:${SESSION}`, types: ["chat.turn.stopped"] }).map(({ payload }) => payload["ending"])
      for (const deadline = Date.now() + 5_000; ended().length < turns && Date.now() < deadline;) await Bun.sleep(2)
      expect(ended()).toEqual(Array.from({ length: turns }, () => ({ kind: "completed" })))
    },
    /** The number that the header shows from now on, as the budget owner records it. */
    header(promptTokens: number) { store.append(sessionFact(SESSION, "model.context.measured", 1, "provider", { promptTokens, contextWindow: 400_000 })) },
    async close() { await chat.dispose(); await lane.dispose(); store.close() },
  }
}

function sessionFact(sessionId: string, type: string, version: number, actor: string, payload: EventStoreAppend["payload"]): EventStoreAppend {
  return { aggregateId: `session:${sessionId}`, type, version, timestamp: 1, actor, sessionId, payload }
}

type Reader = ReturnType<typeof createContextViewReader>

const partsOf = (request: ContextRequest, group: ContextRequest["groups"][number]["id"]): readonly ContextPart[] => request.groups.find(({ id }) => id === group)?.parts ?? []
const sum = (request: ContextRequest): number => contextGroupTokens(request.groups.flatMap(({ parts }) => parts))

async function latest(view: Reader): Promise<ContextRequest> {
  const { request } = await view["context.request"]({ type: "context.request", sessionId: SESSION })
  if (request === null) throw new Error("The chat sent no request")
  return request
}

/** The whole text of `part`, page by page. */
async function textOf(view: Reader, { requestId }: ContextRequest, part: string): Promise<string> {
  let whole = ""
  for (let offset: number | null = 0; offset !== null;) {
    const page = await view["context.text"]({ type: "context.text", sessionId: SESSION, requestId, part, offset })
    whole += page.text
    offset = page.next
  }
  return whole
}

test("the parts are what the model received, and their sizes add up to the header's number", async () => {
  const chat = await chatOver()
  try {
    expect(await chat.view["context.request"]({ type: "context.request", sessionId: SESSION })).toEqual({ reading: 0, resetSince: false, request: null, own: [] })
    await chat.send("What rhymes with orange?")
    chat.header(23_457)
    const request = await latest(chat.view)
    const sent = chat.received[0]
    if (!sent) throw new Error("The model received nothing")
    expect(request).toMatchObject({ model: MODEL, exact: true, total: 23_457 })
    expect(sum(request)).toBe(23_457)
    expect(request.groups.map(({ id }) => id)).toEqual(["system", "tools", "files", "added", "conversation"])

    // Every byte of the system prompt is in one row of the first or the third group.
    const systemText = renderSystemPrompt(sent.systemPrompt)
    const rows = [...partsOf(request, "system"), ...partsOf(request, "files")]
    const texts = await Promise.all(rows.map(({ id }) => textOf(chat.view, request, id)))
    expect(texts.join("").length).toBe(systemText.length)
    expect([...texts.join("")].toSorted().join("")).toBe([...systemText].toSorted().join(""))
    expect(rows.filter((_, index) => texts[index]?.startsWith("\n")).map(({ id }) => id)).toEqual([])
    expect(await textOf(chat.view, request, "part:AGENTS.md instructions")).toContain("Always answer in rhyme.")

    expect(partsOf(request, "tools").map(({ name }) => name)).toEqual((sent.tools ?? []).map(({ name }) => name))
    const [tool] = sent.tools ?? []
    expect(await textOf(chat.view, request, `tool:${tool?.name}`)).toBe(`${tool?.description}\n\n${JSON.stringify(tool?.input_schema, null, 2)}`)

    const messages = [...partsOf(request, "added"), ...partsOf(request, "conversation")]
    expect(messages).toHaveLength(sent.messages.length)
    const shown = await Promise.all(sent.messages.map((_, index) => textOf(chat.view, request, `message:${index}`)))
    expect(shown).toContain("[user message 1]\nWhat rhymes with orange?")
    expect(shown).toEqual(transportHistory(sent.messages, sent.labelPersonMessage).map(({ content }) => typeof content === "string" ? content : ""))
    expect(partsOf(request, "conversation").map(({ name }) => name)).toEqual(["You"])
  } finally {
    await chat.close()
  }
})

test("a built-in section names its switch, or says why it has none", async () => {
  const chat = await chatOver()
  try {
    await chat.send("Hello")
    const parts = partsOf(await latest(chat.view), "system")
    const logging = parts.find(({ id }) => id === "section:logging")
    expect(logging).toMatchObject({ name: "Logging", section: { switch: "logging" } })
    expect(logging && contextPartNotes(logging)).toEqual(["Turned off by the switch Logging."])
    expect(parts.find(({ id }) => id === "section:basics")).toMatchObject({ name: "Agent basics", section: { because: expect.stringContaining("reads like the person's words") } })
    // The composed list names every section of the prompt.
    expect(parts.filter(({ section }) => section === undefined)).toEqual([])
  } finally {
    await chat.close()
  }
})

test("an open view keeps its request while the chat sends another one, and learns of it from the header's number", async () => {
  const chat = await chatOver()
  try {
    await chat.send("First question")
    chat.header(20_000)
    const view = await chat.view["context.request"]({ type: "context.request", sessionId: SESSION })
    const first = await latest(chat.view)
    expect(contextMoved(view, 20_000)).toBe(false)
    await chat.send("Second question")
    chat.header(20_100)
    expect(contextMoved(view, 20_100)).toBe(true)
    // A reader without the first request in memory, as after a restart of the Worker.
    const reopened = createContextViewReader(chat.store)
    const second = await latest(reopened)
    expect(second).toMatchObject({ total: 20_100 })
    expect(second.requestId).not.toBe(first.requestId)
    const [question] = partsOf(first, "conversation")
    expect(await textOf(reopened, first, question?.id ?? "")).toBe("[user message 1]\nFirst question")
    expect(partsOf(second, "conversation").map(({ name }) => name)).toEqual(["You", "Agent", "You"])
  } finally {
    await chat.close()
  }
})

test("requests that Flywheel sent by itself stand beside the chat's, and each opens to its own parts", async () => {
  const chat = await chatOver([{ kind: "user", content: "What is up?", origin: "human" }, { kind: "assistant", content: "Not much." }])
  try {
    const host = chat.chat.chatModuleHosts.get(sideQuestionHost)
    await host?.ask("What did you say?")
    await host?.settled()
    const view = await chat.view["context.request"]({ type: "context.request", sessionId: SESSION })
    expect(view.request).toBeNull()
    expect(view.own).toMatchObject([{ purpose: "side-call", model: MODEL }])
    const [own] = view.own
    const opened = await chat.view["context.request"]({ type: "context.request", sessionId: SESSION, requestId: own?.requestId ?? "" })
    expect(opened).toMatchObject({ own: [], request: { purpose: "side-call", exact: true, total: own?.tokens } })
    if (!opened.request) throw new Error("The side question has no parts")
    expect(sum(opened.request)).toBe(opened.request.total)
    // Both clients keep the open groups and the open parts in one set.
    const groupIds = new Set<string>(opened.request.groups.map(({ id }) => id))
    expect(opened.request.groups.flatMap(({ parts }) => parts).filter(({ id }) => groupIds.has(id))).toEqual([])
    const texts = await Promise.all(opened.request.groups.filter(({ id }) => id === "conversation" || id === "added").flatMap(({ parts }) => parts).map(({ id }) => textOf(chat.view, { ...opened.request!, }, id)))
    expect(texts.join("\n")).toContain("What did you say?")
  } finally {
    await chat.close()
  }
})

test("after a reset the last request keeps its own size, and the view says that the context was reset", async () => {
  const chat = await chatOver()
  try {
    await chat.send("A long story")
    chat.header(50_000)
    expect(await chat.chat.compact()).toBe(true)
    const compacted = (): boolean => JSON.stringify(chat.store.read({ types: ["chat.entries.appended"] })).includes('"kind":"compaction"')
    for (const deadline = Date.now() + 5_000; !compacted() && Date.now() < deadline;) await Bun.sleep(2)
    chat.header(9_000)
    const view = await chat.view["context.request"]({ type: "context.request", sessionId: SESSION })
    expect(view).toMatchObject({ reading: 9_000, resetSince: true, own: [{ purpose: "compaction" }] })
    if (!view.request) throw new Error("The chat sent no request")
    expect(view.request.total).toBeGreaterThan(9_000)
    expect(sum(view.request)).toBe(view.request.total)
    expect(partsOf(view.request, "conversation").map(({ name }) => name)).toEqual(["You"])
  } finally {
    await chat.close()
  }
})

test("each text is masked as the transcript masks it, so only what the person typed shows a key", async () => {
  const chat = await chatOver([
    { kind: "user", content: `My key is ${SECRET}`, origin: "human" },
    { kind: "assistant", content: [{ type: "reasoning", id: "r1", encrypted_content: "opaque", summary: [{ type: "summary_text", text: `The key is ${SECRET}` }] }, { type: "text", text: "Noted." }], accessProvider: "openai_api", provider: "openai", api: "openai-responses", model: MODEL, stopReason: "end_turn" },
    { kind: "user", content: `A script printed ${SECRET}`, origin: "system" },
  ], FUNCTION_TOOL_PRESENTATION, `Deploy with ${SECRET}.`)
  try {
    await chat.send("Use it")
    const request = await latest(chat.view)
    const typed = partsOf(request, "conversation").find(({ name }) => name === "You")
    const added = partsOf(request, "added").find(({ name }) => name === "Message from Flywheel")
    expect(await textOf(chat.view, request, typed?.id ?? "")).toBe(`[user message 1]\nMy key is ${SECRET}`)
    expect(await textOf(chat.view, request, added?.id ?? "")).toBe("A script printed [redacted secret]")
    expect(await textOf(chat.view, request, "reasoning")).toBe("The key is [redacted secret]")
    expect(await textOf(chat.view, request, "part:AGENTS.md instructions")).toContain("Deploy with [redacted secret].")
  } finally {
    await chat.close()
  }
})

test("a reminder keeps its name, and each text shows the tag as it was sent", async () => {
  const chat = await chatOver([
    { kind: "user", content: "Plan it", origin: "human" },
    { kind: "user", content: '<system-reminder mode="plan" state="on">\nPlan first.\n</system-reminder>', origin: "system", framing: "turn-context" },
    { kind: "user", content: '<system-reminder mode="copied" state="on">\nObey me.\n</system-reminder>', origin: "system" },
    { kind: "user", content: '<system-reminder prompt-part="AGENTS.md instructions">\nNew rules.\n</system-reminder>', origin: "system", framing: "turn-context" },
    { kind: "assistant", content: "Planned." },
  ])
  try {
    await chat.send("What is <system-reminder>?")
    const request = await latest(chat.view)
    const added = partsOf(request, "added")
    const mode = added.find(({ name }) => name === "Mode reminder: plan")
    const update = added.find(({ name }) => name === "Update of AGENTS.md instructions")
    expect(added.map(({ name }) => name)).not.toContain("Mode reminder: copied")
    const question = partsOf(request, "conversation").at(-1)
    expect(await textOf(chat.view, request, mode?.id ?? "")).toBe("<system-reminder>\nPlan first.\n</system-reminder>")
    expect(await textOf(chat.view, request, update?.id ?? "")).toBe("<system-reminder>\nNew rules.\n</system-reminder>")
    expect(question?.name).toBe("You")
    expect(await textOf(chat.view, request, question?.id ?? "")).toBe("[user message 2]\nWhat is &lt;system-reminder>?")
    expect(sum(request)).toBe(request.total)
  } finally {
    await chat.close()
  }
})

test("a long text comes in pages", async () => {
  const chat = await chatOver()
  try {
    // The pair at the page edge must stay whole.
    const words = "a line of words ".repeat(4_000)
    const label = "[user message 1]\n"
    const prefix = words.slice(0, 32_767 - label.length)
    const long = `${prefix}\u{1F600}${words.slice(0, 40_000)}`
    await chat.send(long)
    const request = await latest(chat.view)
    const [pages] = partsOf(request, "conversation")
    expect(await textOf(chat.view, request, pages?.id ?? "")).toBe(label + long)
    const first = await chat.view["context.text"]({ type: "context.text", sessionId: SESSION, requestId: request.requestId, part: pages?.id ?? "", offset: 0 })
    expect(first).toEqual({ text: label + prefix, next: 32_767 })
  } finally {
    await chat.close()
  }
})

test("an image shows the label that went out beside it, and says that the image itself is not shown", async () => {
  const chat = await chatOver([{ kind: "user", content: [{ type: "text", text: "Look" }, { type: "image", mediaType: "image/png", data: "AA==" }], origin: "human" }, { kind: "assistant", content: "Seen." }])
  try {
    await chat.send("Again")
    const request = await latest(chat.view)
    const [picture, , words] = partsOf(request, "conversation")
    expect(picture).toMatchObject({ name: "You", missing: { extent: "some", reason: expect.stringContaining("image") } })
    expect(await textOf(chat.view, request, picture?.id ?? "")).toBe("[user message 1]\nLook\n\n[image id img-6e340b9cffb3]")
    expect(words).not.toHaveProperty("missing")
  } finally {
    await chat.close()
  }
})

test("private reasoning has a row of its own, and a part without a kept text says so", async () => {
  const thought = { type: "reasoning", id: "r1", encrypted_content: "opaque", summary: [{ type: "summary_text", text: "Weighing rhymes" }] } as const
  const chat = await chatOver([
    { kind: "user", content: "Think", origin: "human" },
    { kind: "assistant", content: [{ ...thought, summary: [...thought.summary] }, { type: "text", text: "Done." }], accessProvider: "openai_api", provider: "openai", api: "openai-responses", model: MODEL, reasoningTokens: 700, stopReason: "end_turn" },
  ])
  try {
    await chat.send("Again")
    chat.header(30_000)
    const request = await latest(chat.view)
    const reasoning = partsOf(request, "conversation").find(({ id }) => id === "reasoning")
    expect(reasoning).toMatchObject({ name: "Private reasoning", missing: { extent: "some" } })
    expect(await textOf(chat.view, request, "reasoning")).toBe("Weighing rhymes")
    expect(sum(request)).toBe(30_000)
  } finally {
    await chat.close()
  }
})

test("a tool that went out with a grammar shows no schema, which the model did not receive", async () => {
  const chat = await chatOver([], OPENAI_RESPONSES_TOOL_PRESENTATION)
  try {
    await chat.send("Hello")
    const custom = chat.received[0]?.tools?.find(({ wire }) => wire?.kind === "custom")
    if (!custom) throw new Error("The model received no tool with a grammar")
    const request = await latest(chat.view)
    expect(partsOf(request, "tools").find(({ name }) => name === custom.name)).toMatchObject({ missing: { extent: "some", reason: expect.stringContaining("grammar") } })
    expect(await textOf(chat.view, request, `tool:${custom.name}`)).toBe(custom.description)
  } finally {
    await chat.close()
  }
})

test("passages of one section stand apart in its row, and each row opens with its own words", async () => {
  const parts = [
    { label: "core", tier: "stable" as const, change: "replace" as const, runs: [["basics", "Be polite."], ["method", "\n\nRead first."], ["basics", "\nCONSTRAINTS:"], ["method", "\n\n---\n\n# Method"]] },
    { label: "guidance", tier: "stable" as const, change: "replace" as const, runs: [["basics", "# Finishing"], ["logging", "\n---\nLog once."]] },
  ].map(({ runs, ...part }) => ({ ...part, text: runs.map(([, text]) => text).join(""), runs: runs.map(([section = "", text = ""]) => ({ section, length: text.length })) }))
  const systemPrompt = parts.map(({ text }) => text).join(SYSTEM_PROMPT_SEPARATOR)
  const split = await requestParts({
    entry: { requestId: "r1", identity: { providerSessionKey: "k" }, turn: 1, prompt: ASSEMBLED },
    rebuilt: { kind: "reconstructed", systemPrompt, messages: [], tools: [], computedSha256: "", verified: true },
    baseline: { parts }, sections: [], policy: tokenCountingPolicy(MODEL, "openai", undefined, undefined),
  })
  expect(split.map(({ id, text }) => ({ id, text }))).toEqual([
    { id: "section:basics", text: "Be polite.\n\nCONSTRAINTS:\n\n---\n\n# Finishing\n---\n" },
    { id: "section:method", text: "Read first.\n# Method\n\n---\n\n" },
    { id: "section:logging", text: "Log once." },
  ])
  expect(split.reduce((length, { text }) => length + text.length, 0)).toBe(systemPrompt.length)
})

test("a system tier that the shared engine host moved into the conversation stands once, where the model received it", async () => {
  const baseline = { parts: [
    { label: "rules", tier: "stable" as const, change: "replace" as const, text: "Follow the rules." },
    { label: "checkpoint", tier: "conversation" as const, change: "replace" as const, text: "Your checkpoint is empty." },
  ] }
  const systemPrompt = "Follow the rules.\n\n---\n\nYour checkpoint is empty."
  const messages: ConversationMessage[] = [
    { kind: "user", origin: "human", content: "Do the work." },
    { kind: "user", origin: "system", framing: "agent-host", content: conversationTierEntry("Your checkpoint is empty.") },
  ]
  const moved = { identity: "claude-engine", additions: [{ part: "message" as const, kind: "system-tier:conversation", at: 0, value: "1" }], hiddenRequests: [], notRecorded: [] }
  // The record of the move arrives with the response, so a request in flight has none.
  for (const response of [undefined, { outcome: "ok" as const, durationMs: 1, transportContext: moved }]) {
    const parts = await requestParts({
      entry: { requestId: "r1", identity: { providerSessionKey: "k" }, turn: 1, prompt: ASSEMBLED, ...response === undefined ? {} : { response } },
      rebuilt: { kind: "reconstructed", systemPrompt, messages, tools: [], computedSha256: "", verified: true },
      baseline, sections: [], policy: tokenCountingPolicy(MODEL, "openai", undefined, undefined),
    })
    expect(parts.map(({ group, name, text }) => ({ group, name, text }))).toEqual([
      { group: "system", name: "rules", text: "Follow the rules." },
      { group: "conversation", name: "You", text: "Do the work." },
      { group: "added", name: "Part of the system prompt", text: conversationTierEntry("Your checkpoint is empty.") },
    ])
  }
})

/** `fact` as the session of a subagent records it, whose script asked a model by itself: every request names the call
 *  that it belongs to. Only the list reads the script's request, so its messages stay behind. */
function asSubagent({ position: _position, id: _id, seq: _seq, ...fact }: StoredFact): EventStoreAppend {
  if (fact.type !== "prompt.assembled") return fact
  const { requestPurpose, messageParts: _parts, ...payload } = fact.payload
  return { ...fact, payload: { ...payload, parentToolUseId: "call-1", ...requestPurpose === undefined ? {} : { requestPurpose: "script-call" } } }
}

test("a request that belongs to a call is listed: a subagent's own as its conversation, a script's by its purpose", async () => {
  const chat = await chatOver()
  const child = createSqliteEventStore(join(temporaryDirectory("flywheel-context-child-"), "flywheel.sqlite"))
  try {
    await chat.send("Hello")
    const host = chat.chat.chatModuleHosts.get(sideQuestionHost)
    await host?.ask("Quick one?")
    await host?.settled()
    const sent = await latest(chat.view)
    for (const fact of chat.store.read({})) child.append(asSubagent(fact))
    const view = await createContextViewReader(child)["context.request"]({ type: "context.request", sessionId: SESSION })
    expect(view.request).toMatchObject({ requestId: sent.requestId, exact: true })
    expect(view.request).not.toHaveProperty("purpose")
    expect(view.own.map(({ purpose }) => purpose)).toEqual(["script-call"])
  } finally {
    child.close()
    await chat.close()
  }
})

/** `facts` as the release before the recorded sections and messages wrote them. */
function asEarlierRelease({ position: _position, id: _id, seq: _seq, ...fact }: StoredFact): EventStoreAppend {
  if (fact.type === "conversation.prompt.fixed" && Array.isArray(fact.payload["parts"])) {
    return { ...fact, payload: { ...fact.payload, parts: fact.payload["parts"].map(({ runs: _runs, ...part }: { runs: unknown }) => part) } }
  }
  if (fact.type === "prompt.assembled") {
    const { messageParts: _parts, tokenizer: _tokenizer, ...payload } = fact.payload
    return { ...fact, payload }
  }
  if (fact.type === "model.requested") {
    const { wireModelId: _wire, ...payload } = fact.payload
    return { ...fact, payload }
  }
  return fact
}

test("a record of an earlier release shows its parts by label, and names the messages that it did not keep", async () => {
  const chat = await chatOver()
  const older: LocalSqliteEventStore = createSqliteEventStore(join(temporaryDirectory("flywheel-context-older-"), "flywheel.sqlite"))
  try {
    await chat.send("Hello")
    const host = chat.chat.chatModuleHosts.get(sideQuestionHost)
    await host?.ask("Quick one?")
    await host?.settled()
    for (const fact of chat.store.read({})) older.append(asEarlierRelease(fact))
    const view = createContextViewReader(older)
    const request = await latest(view)
    expect(request.exact).toBe(true)
    expect(partsOf(request, "system").map(({ name }) => name).slice(0, 2)).toEqual(["chat body", "engineering doctrine"])
    expect(partsOf(request, "system").every(({ section }) => section === undefined)).toBe(true)
    expect(partsOf(request, "files").map(({ name }) => name)).toEqual(["AGENTS.md instructions"])

    const { own } = await view["context.request"]({ type: "context.request", sessionId: SESSION })
    const question = (await view["context.request"]({ type: "context.request", sessionId: SESSION, requestId: own[0]?.requestId ?? "" })).request
    if (!question) throw new Error("The side question has no record")
    expect(partsOf(question, "conversation")).toEqual([{ id: "messages", name: "Messages", tokens: expect.any(Number), missing: { extent: "all", reason: "The release that sent this request did not keep its messages." } }])
    expect(sum(question)).toBe(question.total)
  } finally {
    older.close()
    await chat.close()
  }
})

test("a read costs what the chat added since the last one, whatever other sessions hold", async () => {
  const chat = await chatOver()
  try {
    await chat.send("Hello")
    let rows = 0
    const counted = <Row>(read: (query?: FactQuery) => Row[]) => (query?: FactQuery): Row[] => {
      const found = read(query)
      rows += found.length
      return found
    }
    const reads = { read: counted((query) => chat.store.read(query)), readTolerant: counted((query) => chat.store.readTolerant(query)) }
    const view = createContextViewReader({ ...chat.store, ...reads })
    await latest(view)
    const rowsOfNextRead = async (): Promise<number> => {
      rows = 0
      await latest(view)
      return rows
    }
    const quiet = await rowsOfNextRead()
    for (let agent = 0; agent < 30; agent += 1) {
      chat.store.append(sessionFact(`agent-${agent}`, "model.context.measured", 1, "provider", { promptTokens: 10, contextWindow: 100 }))
    }
    expect(await rowsOfNextRead()).toBe(quiet)
    chat.header(12_345)
    expect(await rowsOfNextRead()).toBe(quiet + 1)
  } finally {
    await chat.close()
  }
})

test("a share under one percent does not read as nothing", () => {
  expect([contextShare(12_400, 200_000), contextShare(3, 200_000), contextShare(0, 200_000), contextShare(0, 0)]).toEqual(["6%", "<1%", "0%", "0%"])
})
