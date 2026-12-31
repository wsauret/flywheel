import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createTranscriptSearch, type TranscriptSearchService } from "../../../../../src/orchestration/session/conversation-records/transcript-search.js"
import { transcriptSnippetParts } from "../../../../../src/protocol/transcript/search-snippet.js"
import { acquireConversationSearchIndex, type ConversationSearchIndex } from "../../../../../src/infra/substrate/store/conversation-fts.js"
import { buildFtsMatch, searchConversationRecall } from "../../../../../src/infra/substrate/store/search/conversation-recall-search.js"
import { PROJECT_STATE_MAX_BYTES } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { closeFixtures, fixture } from "../../app-service/_project-state-worker-fixture.js"
import { branchBlocks } from "../../../../helpers/branch-blocks.js"
import { indexOutputBlocks } from "../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import type { ConversationEntry } from "../../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import { briefEntryId } from "../../../../../src/infra/substrate/output/user-message-visibility.js"
import { WATCH_EVENT_TAG, watchEventKey } from "../../../../../src/infra/substrate/events/watch-notices.js"
import { turnEndEntryId } from "../../../../../src/orchestration/session/conversation/turn-end-record.js"

let tmpDir: string
let store: LocalSqliteEventStore
let search: TranscriptSearchService
let index: ConversationSearchIndex

const row = (id: string, conversationId: string, name?: string, kind: "chat" | "subagent" | "workflow-agent" = "chat") => ({
  id, conversationId, kind, lastUpdated: "2026-12-01T00:00:00.000Z",
  ...(name === undefined ? {} : { name }),
})
let sessions = [row("s-alpha", "conv-alpha", "Alpha work"), row("s-beta", "conv-beta")]

function append(conversationId: string, entries: ReadonlyArray<{ [key: string]: unknown }>, timestamp = Date.now(), version = 3): void {
  store.append({
    aggregateId: `conversation:${conversationId}`,
    type: "chat.entries.appended",
    version,
    timestamp,
    actor: "flywheel",
    sessionId: conversationId,
    payload: { conversationId, entries },
  })
}

function checkpoint(sessionId: string, conversationId: string, currentState: string): void {
  store.append({
    aggregateId: `session:${sessionId}`,
    type: "conversation.checkpoint.updated",
    version: 1,
    timestamp: Date.now(),
    actor: "flywheel",
    sessionId,
    payload: { conversationId, checkpoint: { designIntent: { text: "", approved: false }, decisions: [], currentState, openQuestions: "", nextStep: "", relevantSkills: [], references: [], workingNotes: "" } },
  })
}
const user = (id: string, parentId: string | null, text: string) => ({ kind: "message", id, parentId, timestamp: new Date().toISOString(), message: { kind: "user", content: text } })
const assistant = (id: string, parentId: string, text: string) => ({ kind: "message", id, parentId, timestamp: new Date().toISOString(), message: { kind: "assistant", content: text } })
const toolCall = (id: string, parentId: string, text: string) => ({ kind: "message", id, parentId, timestamp: new Date().toISOString(), message: { kind: "assistant", content: [{ type: "text", text }, { type: "tool_use", id: `call-${id}`, name: "read", input: {} }] } })
const toolResult = (id: string, parentId: string, toolUseId: string, text: string) => ({ kind: "message", id, parentId, timestamp: new Date().toISOString(), message: { kind: "toolResult", toolUseId, content: [{ type: "text", text }] } })

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-transcript-search-"))
  const dbFile = path.join(tmpDir, "flywheel.sqlite")
  store = createSqliteEventStore(dbFile)
  index = acquireConversationSearchIndex(path.join(tmpDir, "search.sqlite"), asAsyncEventReadSurface(store), [])
  sessions = [row("s-alpha", "conv-alpha", "Alpha work"), row("s-beta", "conv-beta")]
  search = createTranscriptSearch({ index, source: asAsyncEventReadSurface(store), sessions: async () => sessions })
})

afterEach(async () => {
  await index.dispose()
  store.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
  await closeFixtures()
})

describe("transcript search for people", () => {
  test("later commits are excluded from the captured page and count", async () => {
    await index.dispose()
    append("conv-alpha", [user("a", null, "kafka captured")])
    const source = asAsyncEventReadSurface(store)
    index = acquireConversationSearchIndex(path.join(tmpDir, "search.sqlite"), source, [])
    search = createTranscriptSearch({
      index,
      source: {
        ...source,
        async capturePosition() {
          const upper = await source.capturePosition()
          append("conv-alpha", [user("b", "a", "kafka later")])
          return upper
        },
      },
      sessions: async () => sessions,
    })
    const result = await search.search({ query: "kafka", page: 1 })
    expect(result.total).toBe(1)
    expect(result.hits.map((hit) => hit.entryId)).toEqual(["a"])
  })

  test("maps matching messages and tool anchors across sessions and within the selected session", async () => {
    append("conv-alpha", [user("a1", null, "deploy the kafka pipeline at /%5Btest%5D"), assistant("a2", "a1", "The kafka pipeline is deployed.")])
    append("conv-beta", [user("b1", null, "review the migration"), toolCall("b2", "b1", "checking"), toolResult("b3", "b2", "call-b2", "[info] [kafka] consumer lag is zero")])

    const result = await search.search({ query: "kafka", page: 1 })
    expect(result.total).toBe(3)
    expect(result.pageSize).toBe(20)
    expect(result.hits.map((hit) => [hit.sessionId, hit.role, hit.entryId, hit.sessionTitle])).toEqual(expect.arrayContaining([
      ["s-alpha", "user", "a1", "Alpha work"], ["s-alpha", "assistant", "a2", "Alpha work"], ["s-beta", "tool", "call-b2", undefined],
    ]))
    expect(result.hits.every((hit) => hit.snippet.includes("[kafka]"))).toBe(true)
    expect(transcriptSnippetParts(result.hits.find(hit => hit.role === "user")!.snippet).at(-1)?.text).toBe(" pipeline at /%5Btest%5D")
    expect(transcriptSnippetParts(result.hits.find(hit => hit.role === "tool")!.snippet)).toEqual([
      { text: "[info] [", match: false }, { text: "kafka", match: true }, { text: "] consumer lag is zero", match: false },
    ])
    expect((await search.search({ query: "call-b2", page: 1 })).total).toBe(0)
    expect((await search.search({ query: "kafka", sessionId: "s-beta", page: 1 })).hits.map((hit) => hit.entryId)).toEqual(["call-b2"])
    expect(await search.search({ query: "kafka", sessionId: "s-unknown", page: 1 })).toEqual({ hits: [], total: 0, page: 1, pageSize: 20 })
  })

  test("every hit opens to a row under its speaker, and what the transcript hides is neither a hit nor counted", async () => {
    const timestamp = "2026-12-01T00:00:00.000Z"
    const notice = watchEventKey("p1", 5)
    const system = (id: string, content: string) => ({ id, message: { kind: "user" as const, origin: "system" as const, content } })
    const calls = (id: string, content: Extract<Extract<ConversationEntry, { kind: "message" }>["message"], { kind: "assistant" }>["content"]) => ({ id, message: { kind: "assistant" as const, content } })
    const call = (id: string, name: string, input: { [key: string]: unknown }) => ({ type: "tool_use" as const, id, name, input })
    const thought = { type: "thinking" as const, thinking: "Which file is it?" }
    const result = (id: string, toolUseId: string, text = "read") => ({ id, message: { kind: "toolResult" as const, toolUseId, content: [{ type: "text" as const, text }] } })
    const visible = [
      system(briefEntryId("attempt"), "kafka brief"),
      { id: "typed", message: { kind: "user" as const, origin: "human" as const, content: "kafka typed" } },
      calls("calls", [thought, call("first", "read", { path: "kafka.ts" }), call("second", "read", { path: "other.ts" })]), result("r1", "first"), result("r2", "second"),
      calls("spoken", [{ type: "text", text: "reading" }, call("third", "read", { path: "kafka.ts" })]), result("r3", "third"),
      system(notice, `<${WATCH_EVENT_TAG}>\n<description>tail log</description>\n<output>\nkafka lag\n</output>\n</${WATCH_EVENT_TAG}>`),
    ]
    const hidden = [
      system("envelope", "<subagent_notifications>kafka</subagent_notifications>"),
      system(turnEndEntryId({ reason: "paused", pausedBy: "person" }, "k"), "The person interrupted kafka."),
      calls("waits", [thought, call("wait", "process", { action: "wait", process_id: "kafka", query: "kafka" })]), result("r4", "wait", "kafka is up"),
    ]
    const branch = [...visible, ...hidden].map((entry, at, all): ConversationEntry => ({ kind: "message", parentId: all[at - 1]?.id ?? null, timestamp, ...entry }))
    // The result of a call can commit in a later fact than the call.
    append("conv-alpha", branch.slice(0, -1))
    append("conv-alpha", branch.slice(-1))

    const rows = indexOutputBlocks(branchBlocks(branch, { executionCwd: tmpDir }))
    const { hits, total } = await search.search({ query: "kafka", page: 1 })
    expect(Object.fromEntries(hits.map((hit) => [hit.entryId, hit.role]))).toEqual({
      [briefEntryId("attempt")]: "user", typed: "user", first: "assistant", spoken: "assistant", [notice]: "tool",
    })
    expect(total).toBe(hits.length)
    for (const hit of hits) expect({ entryId: hit.entryId, opens: rows.indexOfEntry(hit.entryId) >= 0 }).toEqual({ entryId: hit.entryId, opens: true })
  })

  test("finds an invocation by its arguments and a watch notice by its row, and only an agent finds the text around them", async () => {
    const invoked = (id: string, parentId: string | null, label: string, args?: string) => ({ ...user(id, parentId, ""), message: { kind: "user", origin: "human", content: `Validate the campaignmethod.\n\n${args ?? ""}`, invocation: { label, ...(args === undefined ? {} : { args }) } } })
    const notice = watchEventKey("p1", 5)
    append("conv-alpha", [
      invoked("skill", null, "/experiment start", "faster zanzibar startup"), invoked("bare", "skill", "/papercuts"),
      { ...user(notice, "bare", ""), message: { kind: "user", origin: "system", content: `<${WATCH_EVENT_TAG}>\n<handling>Stop the noticemethod.</handling>\n<description>tail log</description>\n<command_summary>Follow the errors</command_summary>\n<output>\nquokka lag\n</output>\n</${WATCH_EVENT_TAG}>` } },
    ])
    const found = async (query: string) => ({
      hits: (await search.search({ query, page: 1 })).hits.map((hit) => [hit.entryId, hit.role]),
      chats: (await search.findChats({ query, exclude: [] })).chats.map((chat) => [chat.entryId, chat.snippet]),
    })
    expect(await found("zanzibar")).toEqual({ hits: [["skill", "user"]], chats: [["skill", "faster [zanzibar] startup"]] })
    for (const shown of ["quokka", "errors"]) expect((await found(shown)).hits).toEqual([[notice, "tool"]])
    for (const hidden of ["campaignmethod", "noticemethod"]) expect(await found(hidden)).toEqual({ hits: [], chats: [] })

    const upperPosition = await asAsyncEventReadSurface(store).capturePosition()
    const recalled = (query: string) => searchConversationRecall(db, { conversationId: "conv-alpha", match: buildFtsMatch(query), upperPosition, limit: 10 }).map((hit) => [hit.entryId, hit.snippet])
    const db = await index.through(upperPosition)
    expect(recalled("campaignmethod")).toEqual(expect.arrayContaining([["skill", "Validate the [campaignmethod].\n\nfaster zanzibar startup"], ["bare", "Validate the [campaignmethod].\n\n"]]))
    expect(recalled("noticemethod")).toEqual([[notice, expect.stringContaining("Stop the [noticemethod].")]])
  })

  test("a query word with a dot finds the words it names", async () => {
    append("conv-alpha", [user("a1", null, "boot Windows 3.11 from win311.img"), assistant("a2", "a1", "unrelated reply")])
    for (const query of ["3.11 QEMU", "win311.img"]) {
      expect((await search.search({ query, page: 1 })).hits.map((hit) => hit.entryId)).toEqual(["a1"])
    }
  })

  test("blank queries and conversations no session lists yield nothing", async () => {
    append("conv-orphan", [user("o1", null, "kafka orphan")])
    expect((await search.search({ query: "   ", page: 1 })).total).toBe(0)
    expect((await search.search({ query: "kafka", page: 1 })).hits).toEqual([])
  })

  // The deletion of old chats leaves a damaged tree in the store, with no deletion mark for the index to follow.
  test.each([1, 2])("a leftover batch of removed version %d adds nothing to the total", async (version) => {
    append("conv-leftover", [user("o1", null, "kafka leftover")], undefined, version)
    append("conv-alpha", [user("a1", null, "kafka current")])
    const result = await search.search({ query: "kafka", page: 1 })
    expect(result.total).toBe(1)
    expect(result.hits.map((hit) => hit.entryId)).toEqual(["a1"])
  })

  test("pages through many hits with a true total", async () => {
    const entries = Array.from({ length: 25 }, (_, i) => user(`u${i}`, i === 0 ? null : `u${i - 1}`, `kafka note ${i}`))
    append("conv-alpha", entries)
    const first = await search.search({ query: "kafka", page: 1 })
    const second = await search.search({ query: "kafka", page: 2 })
    expect(first.total).toBe(25)
    expect(first.hits.length).toBe(20)
    expect(second.hits.length).toBe(5)
    expect(new Set([...first.hits, ...second.hits].map((hit) => hit.entryId)).size).toBe(25)
  })
})

describe("chat search", () => {
  test("ranks root chats by their best message, never by tool results, and leaves out other sessions and the excluded chat", async () => {
    sessions = [
      row("s-alpha", "conv-alpha", "Alpha work"), row("s-beta", "conv-beta"), row("s-gamma", "conv-gamma"), row("s-lead", "conv-lead"),
      row("s-sub", "conv-sub", undefined, "subagent"), row("s-agent", "conv-agent", undefined, "workflow-agent"),
    ]
    // Many weak hits do not outrank one strong hit.
    append("conv-alpha", Array.from({ length: 6 }, (_, i) => user(`a${i}`, i === 0 ? null : `a${i - 1}`, `dim_land came up once among many other words about unrelated topics number ${i}`)))
    append("conv-beta", [user("b1", null, "build dim_land"), assistant("b2", "b1", "dim_land dim_land is built")])
    append("conv-gamma", [user("g1", null, "run it"), toolResult("g2", "g1", "toolu_1", "dim_land dim_land dim_land")])
    for (const conversationId of ["conv-lead", "conv-sub", "conv-agent"]) append(conversationId, [user(`${conversationId}-1`, null, "dim_land dim_land")])

    const { chats } = await search.findChats({ query: "dim_land", exclude: ["s-lead"] })
    expect(chats.map((chat) => chat.sessionId)).toEqual(["s-beta", "s-alpha"])
    expect(chats[0]?.snippet).toContain("[dim_land]")
    // The best message is the entry a client lands the transcript on.
    expect(chats[0]?.entryId).toBe("b2")
  })

  test("a chat ranks behind any number of stronger hits that cannot answer: tool results, other sessions, or one chat's many messages", async () => {
    sessions = [row("s-alpha", "conv-alpha"), row("s-beta", "conv-beta"), row("s-gamma", "conv-gamma"), row("s-sub", "conv-sub", undefined, "subagent")]
    const many = (prefix: string, make: (id: string, parent: string | null) => { [key: string]: unknown }) =>
      Array.from({ length: 2_100 }, (_, i) => make(`${prefix}${i}`, i === 0 ? null : `${prefix}${i - 1}`))
    append("conv-gamma", many("g", (id, parent) => toolResult(id, parent ?? "root", `toolu_${id}`, "dim_land dim_land")))
    append("conv-sub", many("s", (id, parent) => user(id, parent, "dim_land dim_land")))
    append("conv-alpha", many("a", (id, parent) => user(id, parent, "dim_land dim_land")))
    append("conv-beta", [user("b1", null, "the dim_land table came up once among many other words about unrelated topics")])

    expect((await search.findChats({ query: "dim_land", exclude: [] })).chats.map((chat) => chat.sessionId)).toEqual(["s-alpha", "s-beta"])
  })

  test("a runtime message never ranks a chat, and a message that holds only calls opens at its first call", async () => {
    append("conv-alpha", [{ ...user("a1", null, ""), message: { kind: "user", origin: "system", content: "dim_land dim_land" } }])
    append("conv-beta", [{ ...toolCall("b1", "root", ""), message: { kind: "assistant", content: [{ type: "tool_use", id: "call-b1", name: "read", input: { path: "dim_land.sql" } }] } }])
    expect((await search.findChats({ query: "dim_land", exclude: [] })).chats.map((chat) => [chat.sessionId, chat.entryId])).toEqual([["s-beta", "call-b1"]])
  })

  test("a word being typed searches only from its third letter, and a shorter query still brings the index current", async () => {
    let catchUps = 0
    const counted = createTranscriptSearch({ index: { through: (position) => { catchUps++; return index.through(position) } }, source: asAsyncEventReadSurface(store), sessions: async () => sessions })
    append("conv-alpha", [user("a1", null, "plan the za release dim_l")])
    for (const query of ["", "release za", "dim_l"]) expect(await counted.findChats({ query, exclude: [] })).toEqual({ chats: [] })
    expect(catchUps).toBe(3)
    expect((await counted.findChats({ query: "the", exclude: [] })).chats.map((chat) => chat.sessionId)).toEqual(["s-alpha"])
  })

  test("a withdrawn search stops before its next stage", async () => {
    append("conv-alpha", [user("a1", null, "plan the zanzibar release")])
    const withdrawal = new AbortController()
    const source = asAsyncEventReadSurface(store)
    let catchUps = 0
    let reads = 0
    const withdrawn = createTranscriptSearch({
      index: { through: (position) => { catchUps++; return index.through(position) } },
      source: { ...source, readSlice: (...args: Parameters<typeof source.readSlice>) => { reads++; return source.readSlice(...args) } },
      // A later query replaces this one while the catalog is read.
      sessions: async () => { withdrawal.abort(); return sessions },
    })
    await expect(withdrawn.findChats({ query: "zanzibar", exclude: [] }, withdrawal.signal)).rejects.toMatchObject({ name: "AbortError" })
    expect([catchUps, reads]).toEqual([0, 0])
    expect((await withdrawn.findChats({ query: "zanzibar", exclude: [] })).chats.map((chat) => chat.sessionId)).toEqual(["s-alpha"])
  })

  test("the last word matches as a prefix from its fourth letter while the person types it, and the transcript search stays exact", async () => {
    append("conv-alpha", [user("a1", null, "plan the zanzibar release")])
    for (const query of ["zanz", "release - zanzi", "zanzibar -"]) {
      expect((await search.findChats({ query, exclude: [] })).chats.map((chat) => [chat.sessionId, chat.entryId])).toEqual([["s-alpha", "a1"]])
    }
    // A 3-letter word matches only as itself: as a prefix, it named so many index terms that a search took a second.
    expect(await search.findChats({ query: "zan", exclude: [] })).toEqual({ chats: [] })
    // Only the word being typed is a prefix: an earlier unfinished word matches nothing.
    expect(await search.findChats({ query: "zanzi release", exclude: [] })).toEqual({ chats: [] })
    expect((await search.search({ query: "zanzi", page: 1 })).total).toBe(0)
  })

  // A session list shows the snippet on one line, so a match late in a long message must start near its front.
  test("the snippet is a short window that holds a late match near its start, while the transcript search keeps its long one", async () => {
    const words = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(" ")
    append("conv-alpha", [user("a1", null, `${words("early", 60)} the zanzibar release ships ${words("late", 40)}`)])
    const [chat] = (await search.findChats({ query: "zanzibar", exclude: [] })).chats
    expect(chat?.snippet).toBe("...early57 early58 early59 the [zanzibar] release ships late0 late1 late2...")
    expect((await search.search({ query: "zanzibar", page: 1 })).hits[0]?.snippet.split(" ").length).toBeGreaterThan(20)
  })

  test("requires every word in one message and marks case-insensitive and stemmed matches", async () => {
    append("conv-alpha", [user("a1", null, "open PR 5132 for the provider graph")])
    append("conv-beta", [user("b1", null, "both searches were running slowly")])
    const { chats } = await search.findChats({ query: "pr 5132", exclude: [] })
    expect(chats.map((chat) => chat.sessionId)).toEqual(["s-alpha"])
    expect(chats[0]?.snippet).toBe("open [PR] [5132] for the provider graph")
    expect((await search.findChats({ query: "search run", exclude: [] })).chats[0]?.snippet).toBe("both [searches] were [running] slowly")
    expect(await search.findChats({ query: "5132 running", exclude: [] })).toEqual({ chats: [] })
  })

  test("answers each chat's newest activity, and the current state of its newest checkpoint, or else its newest final message", async () => {
    append("conv-alpha", [user("a1", null, "fix the graph matcher"), assistant("a2", "a1", "The graph matcher is fixed.")], 1_000)
    checkpoint("s-alpha", "conv-alpha", "older state")
    checkpoint("s-alpha", "conv-alpha", `PR 5132 is green and waits on review. ${"x".repeat(400)}`)
    append("conv-beta", [user("b1", null, "graph review"), assistant("b2", "b1", "The graph review found two issues.")], 2_000)
    // Later batches whose model messages call tools hold no final message, more of them than one read takes.
    for (let i = 0; i < 10; i++) {
      append("conv-beta", [toolCall(`b${i}c`, i === 0 ? "b2" : `b${i - 1}r`, "Reading the graph now.")], 3_000 + 2 * i)
      append("conv-beta", [toolResult(`b${i}r`, `b${i}c`, `call-b${i}c`, "contents")], 3_001 + 2 * i)
    }

    const { chats } = await search.findChats({ query: "graph", exclude: [] })
    const alpha = chats.find((chat) => chat.sessionId === "s-alpha")
    const beta = chats.find((chat) => chat.sessionId === "s-beta")
    expect(alpha).toMatchObject({ lastActivityAt: 1_000, excerpt: { source: "checkpoint" } })
    expect(alpha?.excerpt?.text.startsWith("PR 5132 is green and waits on review.")).toBe(true)
    expect(alpha?.excerpt?.text.length).toBeLessThanOrEqual(303)
    expect(beta).toMatchObject({ lastActivityAt: 3_019, excerpt: { source: "final", text: "The graph review found two issues." } })
  })

  test("chats whose newest batches together pass a state response are described one chat, then one batch, at a time", async () => {
    const own = store
    const fx = await fixture()
    store = fx.store
    try {
      await index.dispose()
      index = acquireConversationSearchIndex(path.join(tmpDir, "state-search.sqlite"), asAsyncEventReadSurface(fx.store), [])
      search = createTranscriptSearch({ index, source: fx.client, sessions: async () => sessions })
      const large = "x".repeat(PROJECT_STATE_MAX_BYTES / 2)
      append("conv-alpha", [user("a1", null, "graph alpha"), assistant("a2", "a1", `Alpha is done. ${large}`)], 1_000)
      append("conv-beta", [user("b1", null, "graph review"), assistant("b2", "b1", "The graph review found two issues.")], 2_000)
      append("conv-beta", [toolCall("b3", "b2", large)], 3_000)
      append("conv-beta", [toolResult("b4", "b3", "call-b3", large)], 4_000)
      const { chats } = await search.findChats({ query: "graph", exclude: [] })
      expect(chats.find((chat) => chat.sessionId === "s-alpha")?.excerpt?.text.startsWith("Alpha is done.")).toBe(true)
      expect(chats.find((chat) => chat.sessionId === "s-beta")).toMatchObject({ lastActivityAt: 4_000, excerpt: { source: "final", text: "The graph review found two issues." } })
    } finally {
      store = own
    }
  })
})
