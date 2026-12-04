import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore, openReadonlyEventReader } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createConversationRecall } from "../../../../../src/orchestration/session/conversation-records/conversation-recall.js"
import { acquireConversationSearchIndex, CONVERSATION_FTS_TABLE, type ConversationSearchIndex } from "../../../../../src/infra/substrate/store/conversation-fts.js"
import { tolerantReprojectionFixtures } from "../../../../fixtures/tolerant-reprojection-fixtures.js"
import type { TranscriptSearchSession } from "../../../../../src/orchestration/session/conversation-records/transcript-search.js"

const CONVERSATION_ID = "conv-recall"
const AGGREGATE = `conversation:${CONVERSATION_ID}`

let tmpDir: string
let dbPath: string
let store: LocalSqliteEventStore
let db: Database
let index: ConversationSearchIndex
let sessions: TranscriptSearchSession[]
interface EntryPayload {
  [key: string]: unknown
}

function ts(): string {
  return new Date().toISOString()
}

/** Noon UTC of `date`, as a fact time. */
function day(date: string): number {
  return Date.parse(`${date}T12:00:00.000Z`)
}

function createTree(): void {
  store.append({
    aggregateId: AGGREGATE, type: "chat.tree.created", version: 1, timestamp: Date.now(),
    actor: "flywheel", sessionId: CONVERSATION_ID,
    payload: { conversationId: CONVERSATION_ID, createdAt: ts() },
  })
}

function appendEntries(entries: ReadonlyArray<EntryPayload>): void {
  store.append({
    aggregateId: AGGREGATE, type: "chat.entries.appended", version: 1, timestamp: Date.now(),
    actor: "flywheel", sessionId: CONVERSATION_ID,
    payload: { conversationId: CONVERSATION_ID, entries },
  })
}

function userEntry(id: string, parentId: string | null, text: string, displayOnly?: boolean) {
  return { kind: "message", id, parentId, timestamp: ts(), message: { kind: "user", content: text }, ...(displayOnly ? { displayOnly: true } : {}) }
}

function session(id: string, conversationId: string, name?: string, kind: TranscriptSearchSession["kind"] = "chat", lastUpdated = "2026-12-01T00:00:00.000Z", createdAt?: string): TranscriptSearchSession {
  return { id, conversationId, kind, lastUpdated, ...(name === undefined ? {} : { name }), ...(createdAt === undefined ? {} : { createdAt }) }
}

function appendTo(conversationId: string, entries: ReadonlyArray<EntryPayload>, timestamp = Date.now()): void {
  if (store.read({ aggregateId: `conversation:${conversationId}`, types: ["chat.tree.created"] }).length === 0) {
    store.append({
      aggregateId: `conversation:${conversationId}`, type: "chat.tree.created", version: 1, timestamp,
      actor: "flywheel", sessionId: conversationId, payload: { conversationId, createdAt: ts() },
    })
  }
  // Version 3 is the first that stores a reset compaction.
  store.append({
    aggregateId: `conversation:${conversationId}`, type: "chat.entries.appended", version: 3, timestamp,
    actor: "flywheel", sessionId: conversationId,
    payload: { conversationId, entries },
  })
}

function assistantEntry(id: string, parentId: string | null, text: string, toolUseId?: string, toolName = "read") {
  const content = toolUseId === undefined ? text : [{ type: "text", text }, { type: "tool_use", id: toolUseId, name: toolName, input: {} }]
  return { kind: "message", id, parentId, timestamp: ts(), message: { kind: "assistant", content } }
}

function toolResultEntry(id: string, parentId: string, text: string) {
  return { kind: "message", id, parentId, timestamp: ts(), message: { kind: "toolResult", toolUseId: `call-${id}`, content: [{ type: "text", text }] } }
}

/** A context reset as `ConversationTree.appendCompaction` writes it: the compaction and its opening, in one append,
 *  with one timestamp that no later entry shares. */
function resetEntries(id: string, parentId: string, opening: string, timestamp = "2026-01-01T00:00:00.000Z") {
  return [
    { kind: "compaction", id, parentId, timestamp, mode: "reset", sourceLeafId: parentId, tokensBefore: 100, tokensAfter: 10 },
    { kind: "message", id: `${id}-opening`, parentId: id, timestamp, message: { kind: "user", content: opening, origin: "system" } },
  ]
}

function recallFor(conversationId = CONVERSATION_ID) {
  return createConversationRecall({ store: asAsyncEventReadSurface(store), index, conversationId, sessions: async () => sessions })
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-recall-cap-"))
  dbPath = path.join(tmpDir, "flywheel.sqlite")
  store = createSqliteEventStore(dbPath)
  db = new Database(dbPath, { readonly: true })
  index = acquireConversationSearchIndex(path.join(tmpDir, "search.sqlite"), asAsyncEventReadSurface(store), [])
  sessions = [session("s-own", CONVERSATION_ID, "Own chat")]
})

afterEach(async () => {
  await index.dispose()
  db.close()
  store.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("createConversationRecall", () => {
  test("captures one scope and count boundary even when catch-up indexes a later append", async () => {
    createTree()
    appendEntries([userEntry("a", null, "kafka captured")])
    const source = asAsyncEventReadSurface(store)
    let appended = false
    const recall = createConversationRecall({
      conversationId: CONVERSATION_ID,
      sessions: async () => sessions,
      store: {
        ...source,
        async capturePosition() {
          const upper = await source.capturePosition()
          if (!appended) {
            appended = true
            appendEntries([userEntry("later", "a", "kafka later")])
          }
          return upper
        },
      },
      index: {
        async through() { return index.through(store.currentPosition()) },
        dispose: async () => {},
      },
    })
    const result = await recall({ scope: "all", query: "kafka" })
    expect(result.totalMatches).toBe(1)
    expect(result.hits.map((hit) => hit.entryId)).toEqual(["a"])
    expect((await recallFor()({ scope: "all", query: "kafka" })).totalMatches).toBe(2)
  })

  test("read-only Worker surface is canonically equivalent for search, expansion, and recent assembly", async () => {
    createTree()
    appendEntries([
      userEntry("root", null, "shared kafka root"),
      userEntry("main", "root", "main kafka body"),
      userEntry("fork", "root", "fork kafka body"),
      { kind: "leaf", id: "selected", parentId: "fork", timestamp: ts(), targetId: "main" },
    ])
    const readonly = openReadonlyEventReader(dbPath)
    try {
      const workerRecall = createConversationRecall({
        conversationId: CONVERSATION_ID,
        store: asAsyncEventReadSurface(readonly),
        index,
        sessions: async () => sessions,
      })
      const canonicalRecall = recallFor()
      for (const contract of [
        { scope: "lineage", query: "kafka" },
        { scope: "all", expand: [0, "fork"] },
        { scope: "all" },
      ] as const) {
        expect(await workerRecall(contract)).toEqual(await canonicalRecall(contract))
      }
    } finally {
      readonly.close()
    }
  })

  test("ranked lineage search returns durable IDs and FTS snippets without full bodies", async () => {
    createTree()
    appendEntries([userEntry("a", null, "first turn about widgets")])
    appendEntries([userEntry("b", "a", "the kafka pipeline broke during deploy")])
    const recall = recallFor()
    const result = await recall({ scope: "lineage", query: "kafka" })
    expect(result.hits.length).toBe(1)
    const hit = result.hits[0]
    expect(hit?.role).toBe("user")
    expect(hit?.summary).toContain("kafka")
    expect(hit?.snippet).toContain("[kafka]")
    expect(hit?.index).toBe(1)
    expect(hit?.entryId).toBe("b")
    expect(hit).not.toHaveProperty("text")
  })

  test("displayOnly entry is skipped and does not consume an index", async () => {
    createTree()
    appendEntries([userEntry("a", null, "kafka one")])
    appendEntries([userEntry("b", "a", "diagnostic kafka", true)])
    appendEntries([userEntry("c", "b", "kafka three")])
    const recall = recallFor()
    const result = await recall({ scope: "lineage" })
    // displayOnly "b" is filtered, so the contiguous indices are a=0, c=1.
    expect(result.hits.map((h) => h.index)).toEqual([0, 1])
    expect(result.hits.every((h) => h.summary !== "diagnostic kafka")).toBe(true)
  })

  test("compaction entry surfaces as role compaction", async () => {
    createTree()
    appendEntries([userEntry("a", null, "set up the kafka consumer")])
    appendEntries([{
      kind: "compaction", id: "c1", parentId: "a", timestamp: ts(),
      summary: "Summary: kafka consumer configured and tested.",
      retainedMessages: [{ kind: "user", content: "set up the kafka consumer" }],
      sourceLeafId: "a", tokensBefore: 100, tokensAfter: 20,
    }])
    const recall = recallFor()
    const result = await recall({ scope: "lineage", query: "kafka" })
    expect(result.hits.some((h) => h.role === "compaction")).toBe(true)
  })

  test("chat_tree orphan-fts conversation-recall reaches the exact mapping diagnostic", async () => {
    createTree()
    appendEntries([userEntry("root", null, "valid root")])
    db.close()
    await index.through(store.currentPosition())
    const writable = new Database(path.join(tmpDir, "search.sqlite"))
    writable.query(`insert into ${CONVERSATION_FTS_TABLE} (content, conversation_id, entry_id, entry_kind, role, source_position) values (?, ?, ?, ?, ?, 0)`).run(
      "orphan recall row",
      CONVERSATION_ID,
      "orphan-entry",
      "message",
      "user",
    )
    writable.close()
    db = new Database(dbPath, { readonly: true })

    await expect(recallFor()({ scope: "all", query: "orphan" })).rejects.toThrow("selected FTS hit did not map exactly once")
  })

  test("chat_tree invalid JSON conversation-recall fails strict projection before FTS mapping", async () => {
    const payloadBytes = tolerantReprojectionFixtures.chat_tree.failures["invalid JSON"].payloadBytes
    createTree()
    appendEntries([userEntry("root", null, "valid root")])
    db.close()
    const writable = new Database(dbPath)
    writable.query("update event set payload = ? where aggregate_id = ? and type = 'chat.tree.created'").run(payloadBytes, AGGREGATE)
    await index.through(store.currentPosition())
    const derived = new Database(path.join(tmpDir, "search.sqlite"))
    derived.query(`insert into ${CONVERSATION_FTS_TABLE} (content, conversation_id, entry_id, entry_kind, role, source_position) values (?, ?, ?, ?, ?, 0)`).run(
      "orphan strict precedence",
      CONVERSATION_ID,
      "orphan-entry",
      "message",
      "user",
    )
    derived.close()
    writable.close()
    db = new Database(dbPath, { readonly: true })

    await expect(recallFor()({ scope: "all", query: "orphan" })).rejects.toThrow()
    try {
      await recallFor()({ scope: "all", query: "orphan" })
    } catch (error) {
      expect(String(error)).not.toContain("selected FTS hit did not map exactly once")
    }
  })

  test("a degraded record uses its validated source identity and dedicated rendering", async () => {
    createTree()
    appendEntries([userEntry("orphan", "missing", "degraded searchable identity")])
    const recall = recallFor()

    expect((await recall({ scope: "all", query: "degraded" })).hits[0]).toMatchObject({ role: "degraded", summary: "Part of this transcript could not be displayed." })
    expect((await recall({ scope: "all" })).hits[0]).toMatchObject({ role: "degraded", summary: "Part of this transcript could not be displayed." })
  })

  test("lineage excludes an off-branch degraded source while all includes it", async () => {
    createTree()
    appendEntries([userEntry("root", null, "shared root")])
    appendEntries([userEntry("main", "root", "main branch")])
    appendEntries([userEntry("fork", "root", "fork branch")])
    appendEntries([userEntry("broken-fork", "missing", "degraded branch source")])
    appendEntries([{ kind: "leaf", id: "selected", parentId: "fork", timestamp: ts(), targetId: "main" }])
    const recall = recallFor()

    expect((await recall({ scope: "lineage" })).hits.some((hit) => hit.role === "degraded")).toBe(false)
    expect((await recall({ scope: "all" })).hits.some((hit) => hit.role === "degraded")).toBe(true)
  })

  test("scope all returns a sibling-branch hit that lineage excludes", async () => {
    createTree()
    appendEntries([userEntry("root", null, "shared root turn")])
    // Active branch tip.
    appendEntries([userEntry("main", "root", "main branch work")])
    // Off-lineage sibling chained off the shared root.
    appendEntries([userEntry("fork", "root", "fork branch holds the magicword")])
    appendEntries([{ kind: "leaf", id: "selected", parentId: "fork", timestamp: ts(), targetId: "main" }])
    const recall = recallFor()
    expect((await recall({ scope: "lineage", query: "magicword" })).hits.length).toBe(0)
    const all = await recall({ scope: "all", query: "magicword" })
    expect(all.hits.length).toBe(1)
    expect(all.hits[0]?.summary).toContain("magicword")
  })

  test("expand accepts numeric coordinates and durable IDs with bounded reads", async () => {
    createTree()
    appendEntries([userEntry("a", null, "alpha turn")])
    appendEntries([userEntry("b", "a", "beta turn with more text to render fully")])
    const recall = recallFor()
    const ok = await recall({ scope: "lineage", expand: [1, "a"], offset: 6, limit: 4 })
    expect(ok.hits).toEqual([
      expect.objectContaining({ index: 1, entryId: "b", text: "urn ", totalLength: 40, nextOffset: 10 }),
      expect.objectContaining({ index: 0, entryId: "a", text: "turn", totalLength: 10 }),
    ])
    expect(ok.invalidExpand).toBeUndefined()
    const bad = await recall({ scope: "lineage", expand: [99] })
    expect(bad.hits.length).toBe(0)
    expect(bad.invalidExpand).toEqual([99])
  })

  test("exact IDs cannot cross the selected scope or owning conversation", async () => {
    createTree()
    appendEntries([userEntry("root", null, "shared")])
    appendEntries([userEntry("main", "root", "main body")])
    appendEntries([userEntry("fork", "root", "fork body")])
    appendEntries([{ kind: "leaf", id: "selected", parentId: "fork", timestamp: ts(), targetId: "main" }])
    const recall = recallFor()

    expect((await recall({ scope: "lineage", expand: ["fork"] })).invalidExpand).toEqual(["fork"])
    expect((await recall({ scope: "all", expand: ["fork"] })).hits[0]).toMatchObject({
      entryId: "fork",
      text: "fork body",
      totalLength: 9,
    })
    expect((await recall({ scope: "all", expand: ["entry-from-another-conversation"] })).invalidExpand)
      .toEqual(["entry-from-another-conversation"])
  })

  test("totalMatches reflects the true match count and is stable across pages", async () => {
    createTree()
    // Seed more than RECALL_PAGE_SIZE * 2 (= 10) matching entries on one chain so
    // the per-page fetch limit can no longer fill the count.
    const total = 14
    let parent: string | null = null
    for (let i = 0; i < total; i++) {
      const id = `m${i}`
      appendEntries([userEntry(id, parent, "kafka rebalance event")])
      parent = id
    }
    const recall = recallFor()
    const page1 = await recall({ scope: "lineage", query: "kafka", page: 1 })
    const page2 = await recall({ scope: "lineage", query: "kafka", page: 2 })
    const page3 = await recall({ scope: "lineage", query: "kafka", page: 3 })
    // True total, not the fetch-limit-capped rendered.length, and identical on
    // every page rather than growing with the per-page fetch window.
    expect(page1.totalMatches).toBe(total)
    expect(page2.totalMatches).toBe(total)
    expect(page3.totalMatches).toBe(total)
    // The page window itself is still RECALL_PAGE_SIZE (= 5).
    expect(page1.hits.length).toBe(5)
    expect(page2.hits.length).toBe(5)
  })

  test("hyphenated query term matches content tokenized on the hyphen", async () => {
    createTree()
    appendEntries([userEntry("a", null, "rolled out the feature-flag system")])
    appendEntries([userEntry("b", "a", "unrelated turn")])
    const recall = recallFor()
    // "feature-flag" must not glue into the bareword "featureflag"; it must match
    // the content that tokenizes as feature + flag.
    const result = await recall({ scope: "lineage", query: "feature-flag" })
    expect(result.hits.length).toBe(1)
    expect(result.hits[0]?.index).toBe(0)
    expect(result.totalMatches).toBe(1)
  })

  test("scope all flattens a branching+linear tree parent-before-child deterministically", async () => {
    createTree()
    // Branch at the root, then a linear chain under each branch.
    appendEntries([userEntry("root", null, "shared marker")])
    appendEntries([userEntry("left", "root", "marker left")])
    appendEntries([userEntry("left-1", "left", "marker left-one")])
    appendEntries([userEntry("right", "root", "marker right")])
    appendEntries([userEntry("right-1", "right", "marker right-one")])
    appendEntries([userEntry("right-2", "right-1", "marker right-two")])
    const recall = recallFor()
    // scope:all uses topoFlatten. Pre-order DFS by insertion order: root, then
    // the left subtree fully, then the right subtree fully. Each parent precedes
    // its children, and the order is reproducible across runs.
    const all = await recall({ scope: "all", query: "marker", page: 1 })
    expect(all.totalMatches).toBe(6)
    const first = await recall({ scope: "all", expand: [0, 1, 2, 3, 4] })
    const last = await recall({ scope: "all", expand: [5] })
    const ordered = [...first.hits, ...last.hits].map((h) => h.text)
    expect(ordered[0]).toContain("shared marker")
    expect(ordered[1]).toContain("marker left")
    expect(ordered[2]).toContain("marker left-one")
    expect(ordered[3]).toContain("marker right")
    expect(ordered[4]).toContain("marker right-one")
    expect(ordered[5]).toContain("marker right-two")
  })

  test("no query and no expand returns the recent tail", async () => {
    createTree()
    let parent: string | null = null
    for (let i = 0; i < 30; i++) {
      const id = `m${i}`
      appendEntries([userEntry(id, parent, `turn number ${i}`)])
      parent = id
    }
    const recall = recallFor()
    const result = await recall({ scope: "lineage" })
    // DEFAULT_RECENT = 25.
    expect(result.hits.length).toBe(25)
    expect(result.hits.at(-1)?.summary).toContain("turn number 29")
  })

  test("recent and expansion reads do not acquire FTS catch-up", async () => {
    createTree()
    appendEntries([userEntry("a", null, "first body")])
    const recall = createConversationRecall({
      conversationId: CONVERSATION_ID,
      store: asAsyncEventReadSurface(store),
      sessions: async () => sessions,
      index: {
        through: async () => { throw new Error("FTS catch-up must not run") },
        dispose: async () => {},
      },
    })

    expect((await recall({ scope: "all" })).hits[0]?.entryId).toBe("a")
    expect((await recall({ scope: "all", expand: ["a"] })).hits[0]?.text).toBe("first body")
  })
})

describe("recall across the project's root chats", () => {
  /** The caller's own chat, a second root chat with a reset, a subagent, a workflow agent, and a conversation that no
   *  catalog session lists (a deleted chat). */
  function seedProject(): void {
    sessions = [
      session("s-own", CONVERSATION_ID, "Own chat", "chat", "2026-12-03T00:00:00.000Z", "2026-11-01T00:00:00.000Z"),
      // A rename moved its metadata time past its newest entry; a list orders and filters by the entry.
      session("s-other", "conv-other", "Kafka rollout", "chat", "2026-12-05T00:00:00.000Z", "2026-11-20T00:00:00.000Z"),
      session("s-child", "conv-child", "Child", "subagent"),
      session("s-agent", "conv-agent", "Agent", "workflow-agent"),
    ]
    appendTo(CONVERSATION_ID, [userEntry("own-1", null, "own words")], day("2026-11-19"))
    appendTo("conv-other", [userEntry("o1", null, "plan the kafka consumer rollout")], day("2026-11-20"))
    appendTo("conv-other", [assistantEntry("o2", "o1", "the consumer rollout needs a kafka partition plan", "call-o3")], day("2026-11-21"))
    appendTo("conv-other", [toolResultEntry("o3", "o2", "kafka consumer rollout tool output")], day("2026-11-22"))
    appendTo("conv-other", resetEntries("reset", "o3", "checkpoint secret kafka consumer rollout"), day("2026-11-23"))
    appendTo("conv-other", [userEntry("o4", "reset-opening", "kafka only")], day("2026-11-24"))
    appendTo("conv-other", [assistantEntry("o5", "o4", "rollout finished")], day("2026-12-01"))
    appendTo("conv-other", [assistantEntry("o6", "o5", "reading my notes", "call-o7", "checkpoint_read")], day("2026-12-02"))
    appendTo("conv-other", [toolResultEntry("o7", "o6", "checkpoint secret kafka state")], day("2026-12-02"))
    appendTo(CONVERSATION_ID, [userEntry("own-2", "own-1", "more own words")], day("2026-12-03"))
    appendTo("conv-child", [userEntry("c1", null, "kafka consumer rollout in a child")], day("2026-12-03"))
    appendTo("conv-agent", [userEntry("a1", null, "kafka consumer rollout in a workflow agent")], day("2026-12-03"))
    appendTo("conv-deleted", [userEntry("d1", null, "kafka consumer rollout in a deleted chat")], day("2026-12-03"))
  }

  test("project search finds every word in the user and model rows of root chats only, and never a reset", async () => {
    seedProject()
    const result = await recallFor()({ scope: "project", query: "kafka consumer rollout" })
    expect(result.hits.map((hit) => hit.entryId).toSorted()).toEqual(["o1", "o2"])
    expect(result.hasMore).toBe(false)
    expect(result.totalMatches).toBeUndefined()
    const o2 = result.hits.find((hit) => hit.entryId === "o2")
    expect(o2).toMatchObject({ sessionId: "s-other", sessionTitle: "Kafka rollout", index: 1, role: "assistant" })
    expect(o2?.snippet).toContain("[kafka]")
    expect(Number.isNaN(Date.parse(o2?.timestamp ?? ""))).toBe(false)
    // Every word must match: "kafka only" alone holds "kafka" but not "rollout".
    expect((await recallFor()({ scope: "project", query: "kafka rollout" })).hits.map((hit) => hit.entryId)).not.toContain("o4")
  })

  test("project search widens with match any and with roles, and still never shows a reset", async () => {
    seedProject()
    const any = await recallFor()({ scope: "project", query: "kafka rollout", match: "any" })
    expect(any.hits.map((hit) => hit.entryId)).toContain("o4")
    const tools = await recallFor()({ scope: "project", query: "kafka", roles: ["tool"] })
    expect(tools.hits.map((hit) => hit.entryId)).toEqual(["o3"])
    const summaries = await recallFor()({ scope: "project", query: "secret", roles: ["user", "summary"] })
    expect(summaries.hits).toEqual([])
  })

  test("project search pages and says whether more follow", async () => {
    sessions = [session("s-own", CONVERSATION_ID), session("s-other", "conv-other")]
    createTree()
    let parent: string | null = null
    for (let i = 0; i < 7; i++) {
      appendTo("conv-other", [userEntry(`m${i}`, parent, "zebra stripes")])
      parent = `m${i}`
    }
    const first = await recallFor()({ scope: "project", query: "zebra" })
    const second = await recallFor()({ scope: "project", query: "zebra", page: 2 })
    expect(first.hits.length).toBe(5)
    expect(first.hasMore).toBe(true)
    expect(second.hits.length).toBe(2)
    expect(second.hasMore).toBe(false)
    expect(new Set([...first.hits, ...second.hits].map((hit) => hit.entryId)).size).toBe(7)
  })

  test("a subagent or workflow agent is refused the other chats and still reads its own conversation", async () => {
    seedProject()
    for (const conversationId of ["conv-child", "conv-agent", "conv-unlisted"]) {
      const recall = recallFor(conversationId)
      for (const input of [{ scope: "project", query: "kafka" }, { scope: "lineage", action: "list" }, { scope: "lineage", conversation: "s-other", from: 0 }] as const) {
        const result = await recall(input)
        expect(result.refusal).toContain("Only a root chat")
        expect(result.hits).toEqual([])
      }
    }
    expect((await recallFor("conv-child")({ scope: "lineage", query: "kafka" })).hits.map((hit) => hit.entryId)).toEqual(["c1"])
  })

  test("list answers root chats newest first with their times and final message, never their checkpoint, and pages", async () => {
    seedProject()
    store.append({
      aggregateId: "session:s-other", type: "conversation.checkpoint.updated", version: 1, timestamp: Date.now(), actor: "flywheel", sessionId: "s-other",
      payload: { conversationId: "conv-other", checkpoint: { designIntent: { text: "", approved: false }, decisions: [], currentState: "private checkpoint state", openQuestions: "", nextStep: "", relevantSkills: [], references: [], workingNotes: "" } },
    })
    const listed = await recallFor()({ scope: "lineage", action: "list" })
    expect(listed.chats?.map((chat) => chat.sessionId)).toEqual(["s-own", "s-other"])
    expect(listed.totalChats).toBe(2)
    const other = listed.chats?.[1]
    expect(other).toMatchObject({ title: "Kafka rollout", createdAt: "2026-11-20T00:00:00.000Z", lastActivityAt: "2026-12-02T12:00:00.000Z", excerpt: "rollout finished" })
    expect(JSON.stringify(listed)).not.toContain("private checkpoint state")

    // s-0 holds the entries of the caller's chat; the others have none and are as active as their metadata.
    sessions = Array.from({ length: 12 }, (_, i) => session(`s-${i}`, i === 0 ? CONVERSATION_ID : `conv-${i}`, undefined, "chat", `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00.000Z`))
    const page2 = await recallFor()({ scope: "project", action: "list", page: 2 })
    expect(page2.chats?.map((chat) => chat.sessionId)).toEqual(["s-2", "s-1"])
    expect(page2.totalChats).toBe(12)
  })

  test("list narrows by query and by dates", async () => {
    seedProject()
    const found = await recallFor()({ scope: "project", action: "list", query: "partition" })
    expect(found.chats?.map((chat) => [chat.sessionId, chat.entryId])).toEqual([["s-other", "o2"]])
    expect(found.hasMore).toBe(false)
    expect((await recallFor()({ scope: "project", action: "list", since: "2026-12-03" })).chats?.map((chat) => chat.sessionId)).toEqual(["s-own"])
    expect((await recallFor()({ scope: "project", action: "list", until: "2026-11-10" })).chats?.map((chat) => chat.sessionId)).toEqual(["s-own"])
    // The chat was active after the bound, but its only match was written before it.
    expect((await recallFor()({ scope: "project", action: "list", query: "partition", since: "2026-11-25" })).chats).toEqual([])
    expect((await recallFor()({ scope: "project", action: "list", query: "partition", until: "2026-11-21" })).chats?.map((chat) => chat.entryId)).toEqual(["o2"])
  })

  test("a fork's copied reset hides only its opening: the turns after it read, search, and list as any other", async () => {
    sessions = [session("s-own", CONVERSATION_ID), session("s-fork", "conv-fork", "Fork")]
    appendTo(CONVERSATION_ID, [userEntry("own-1", null, "own words")])
    // A fork copies its whole branch in one fact, the reset and the turns after it included.
    appendTo("conv-fork", [
      userEntry("f1", null, "walrus before the reset"),
      ...resetEntries("f-reset", "f1", "zebra checkpoint walrus restated"),
      userEntry("f2", "f-reset-opening", "walrus after the reset"),
      assistantEntry("f3", "f2", "walrus answer"),
    ])
    const read = await recallFor()({ scope: "lineage", conversation: "s-fork", from: 0 })
    expect(read.hits.map((hit) => hit.entryId)).toEqual(["f1", "f2", "f3"])
    const found = await recallFor()({ scope: "project", query: "walrus" })
    expect(found.hits.map((hit) => [hit.entryId, hit.index]).toSorted()).toEqual([["f1", 0], ["f2", 1], ["f3", 2]])
    expect((await recallFor()({ scope: "project", query: "zebra" })).hits).toEqual([])
    expect((await recallFor()({ scope: "project", action: "list", query: "zebra" })).chats).toEqual([])
    expect((await recallFor()({ scope: "project", action: "list", query: "after reset" })).chats?.map((chat) => chat.entryId)).toEqual(["f2"])
  })

  test("project search answers only rows on a chat's active branch, each with its coordinate, and pages over them alone", async () => {
    sessions = [session("s-own", CONVERSATION_ID), session("s-other", "conv-other")]
    appendTo(CONVERSATION_ID, [userEntry("own-1", null, "own words")])
    appendTo("conv-other", [userEntry("b1", null, "narwhal root")])
    for (let i = 0; i < 6; i++) appendTo("conv-other", [userEntry(`gone-${i}`, i === 0 ? "b1" : `gone-${i - 1}`, "narwhal narwhal narwhal abandoned")])
    appendTo("conv-other", [userEntry("b2", "b1", "narwhal kept")])
    const found = await recallFor()({ scope: "project", query: "narwhal" })
    expect(found.hits.map((hit) => [hit.entryId, hit.index]).toSorted()).toEqual([["b1", 0], ["b2", 1]])
    expect(found.hasMore).toBe(false)
  })

  test("a date bound decides the rows near it by their own fact time, also when facts committed out of time order", async () => {
    createTree()
    const at = (seconds: number) => Date.parse("2026-12-01T12:00:00.000Z") + seconds * 1_000
    appendTo(CONVERSATION_ID, [userEntry("first", null, "heron")], at(10))
    // Committed later, written earlier: a concurrent writer.
    appendTo(CONVERSATION_ID, [userEntry("second", "first", "heron")], at(5))
    appendTo(CONVERSATION_ID, [userEntry("third", "second", "heron")], at(20))
    const recall = recallFor()
    const bound = new Date(at(8)).toISOString()
    const since = await recall({ scope: "lineage", query: "heron", since: bound })
    expect(since.hits.map((hit) => hit.entryId).toSorted()).toEqual(["first", "third"])
    expect(since.totalMatches).toBe(2)
    expect((await recall({ scope: "all", query: "heron", until: bound })).hits.map((hit) => hit.entryId)).toEqual(["second"])
  })

  test("an explicit action decides the operation and refuses what it lacks or what another action takes", async () => {
    seedProject()
    const recall = recallFor()
    for (const [input, refusal] of [
      [{ scope: "lineage", action: "search" }, "Action search needs a query"],
      [{ scope: "lineage", action: "search", query: "kafka", from: 0 }, "Action search takes no from or expand"],
      [{ scope: "lineage", action: "read", query: "kafka", from: 0 }, "Action read takes no query"],
      [{ scope: "lineage", action: "read" }, "Action read needs from or expand"],
      [{ scope: "project", action: "list", conversation: "s-other" }, "Action list takes no from, expand, or conversation"],
      [{ scope: "project", action: "read", from: 0 }, "needs conversation"],
    ] as const) {
      const result = await recall(input)
      expect(result.refusal).toContain(refusal)
      expect(result.hits).toEqual([])
    }
    expect((await recall({ scope: "project", action: "search", query: "partition" })).hits.map((hit) => hit.entryId)).toEqual(["o2"])
    expect((await recall({ scope: "project", action: "read", conversation: "s-other", from: 1, count: 1 })).hits.map((hit) => hit.entryId)).toEqual(["o2"])
  })

  test("conversation reads another root chat's active branch without its reset, numbered as its search hits", async () => {
    seedProject()
    const read = await recallFor()({ scope: "lineage", conversation: "s-other", from: 0, count: 20 })
    expect(read.conversation).toEqual({ sessionId: "s-other", title: "Kafka rollout" })
    expect(read.hits.map((hit) => [hit.index, hit.entryId])).toEqual([[0, "o1"], [1, "o2"], [2, "o3"], [3, "o4"], [4, "o5"], [5, "o6"]])
    expect(JSON.stringify(read)).not.toContain("checkpoint secret")
    expect(read.nextIndex).toBeUndefined()
    expect((await recallFor()({ scope: "lineage", conversation: "s-other", expand: ["o2", "reset-opening", "reset", "o7"] })).invalidExpand).toEqual(["reset-opening", "reset", "o7"])
    expect((await recallFor()({ scope: "project", conversation: "s-other", query: "partition" })).hits.map((hit) => [hit.sessionId, hit.index])).toEqual([["s-other", 1]])
    for (const conversation of ["s-child", "s-agent", "s-deleted"]) {
      expect((await recallFor()({ scope: "lineage", conversation, from: 0 })).refusal).toContain("is not a root chat")
    }
  })

  test("a range read returns count entries from a coordinate or id within one call's budget, and the next coordinate", async () => {
    createTree()
    let parent: string | null = null
    for (let i = 0; i < 25; i++) {
      appendEntries([userEntry(`m${i}`, parent, `turn ${i} ${"x".repeat(5_000)}`)])
      parent = `m${i}`
    }
    appendEntries([userEntry("fork", "m0", "fork turn")])
    appendEntries([{ kind: "leaf", id: "selected", parentId: "fork", timestamp: ts(), targetId: "m24" }])
    const recall = recallFor()
    const byCoordinate = await recall({ scope: "lineage", from: 3, count: 4 })
    expect(byCoordinate.hits.map((hit) => hit.entryId)).toEqual(["m3", "m4", "m5", "m6"])
    expect(byCoordinate.nextIndex).toBe(7)
    const wide = await recall({ scope: "lineage", from: "m2", count: 20 })
    expect(wide.hits.length).toBe(20)
    expect(wide.hits.reduce((sum, hit) => sum + (hit.text?.length ?? 0), 0)).toBeLessThanOrEqual(40_000)
    expect(wide.hits[0]?.nextOffset).toBe(2_000)
    expect(wide.nextIndex).toBe(22)
    expect((await recall({ scope: "lineage", from: 23, count: 5 })).nextIndex).toBeUndefined()
    const all = await recall({ scope: "all", from: 0, count: 2 })
    expect(all.hits.map((hit) => hit.entryId)).toEqual(["m0", "m1"])
    expect((await recall({ scope: "all", from: "fork", count: 1 })).hits[0]?.text).toBe("fork turn")
    expect((await recall({ scope: "lineage", from: "fork" })).invalidExpand).toEqual(["fork"])
  })

  test("since and until bound a search by when its facts were written, and roles narrow it", async () => {
    createTree()
    appendTo(CONVERSATION_ID, [userEntry("old", null, "gamma early")], day("2026-11-01"))
    appendTo(CONVERSATION_ID, [assistantEntry("mid", "old", "gamma middle")], day("2026-11-15"))
    appendTo(CONVERSATION_ID, [userEntry("new", "mid", "gamma late")], day("2026-12-01"))
    const recall = recallFor()
    const ids = async (input: Parameters<typeof recall>[0]) => (await recall(input)).hits.map((hit) => hit.entryId).toSorted()
    expect(await ids({ scope: "lineage", query: "gamma", since: "2026-11-10" })).toEqual(["mid", "new"])
    expect(await ids({ scope: "lineage", query: "gamma", until: "2026-11-15" })).toEqual(["mid", "old"])
    expect(await ids({ scope: "all", query: "gamma", since: "2026-11-10", until: "2026-11-20T00:00:00Z" })).toEqual(["mid"])
    expect(await ids({ scope: "lineage", query: "gamma", roles: ["user"] })).toEqual(["new", "old"])
    expect((await recall({ scope: "lineage", query: "gamma", since: "2026-11-10" })).totalMatches).toBe(2)
    expect(await ids({ scope: "lineage", query: "gamma middle" })).toEqual(["mid", "new", "old"])
    expect(await ids({ scope: "lineage", query: "gamma middle", match: "all" })).toEqual(["mid"])
  })
})
