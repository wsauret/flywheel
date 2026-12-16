import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { runToCompletion } from "../../../../../../src/infra/process/task-scheduling.js"
import type { ContentBlock } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { planSessionContent } from "../../../../../../src/infra/substrate/session-content.js"
import type { ConversationEntry, MessageEntry } from "../../../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import { conversationCorrectionFact, planConversationCorrection } from "../../../../../../src/orchestration/session/conversation/tree/conversation-history-correction.js"
import { createHistoryCorrection, HISTORY_CORRECTION_PASS_ID, historyCorrected, runHistoryCorrectionScan, startHistoryCorrectionPass } from "../../../../../../src/orchestration/session/conversation/tree/conversation-history-correction-pass.js"
import { ConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree.js"
import { buildCommittedForkMessagesWork } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-context.js"
import { ConversationTreeStorage } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-storage.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"
import { appendBelowWriteGate } from "../../../../../helpers/legacy-conversation-history.js"
import { laterProcessWithDamagedPages } from "../../../../../helpers/damaged-fold-pages.js"

const SESSION_ID = "session-correction"

let baseDir: string
let store: LocalSqliteEventStore
let clock = 0

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-history-correction-"))
  store = createSqliteEventStore(resolveEventStoreDbFile(baseDir))
  clock = 0
})

afterEach(() => {
  store.close()
  fs.rmSync(baseDir, { recursive: true, force: true })
})

function at(): string {
  clock += 1
  return new Date(Date.UTC(2026, 10, 1, 0, 0, clock)).toISOString()
}

function entry(id: string, parentId: string | null, message: MessageEntry["message"]): ConversationEntry {
  return { kind: "message", id, parentId, timestamp: at(), message }
}

function calls(...uses: readonly (readonly [id: string, name: string])[]): MessageEntry["message"] {
  return { kind: "assistant", content: uses.map(([id, name]): ContentBlock => ({ type: "tool_use", id, name, input: {} })) }
}

function result(toolUseId: string, text: string, extra: { isError?: true; interrupted?: true } = {}): ToolResult {
  return { kind: "toolResult", toolUseId, content: [{ type: "text", text }], ...extra }
}

type ToolResult = Extract<MessageEntry["message"], { kind: "toolResult" }>

/** The gap that writers before 2026-11-30 stored when they lowered results that no longer followed their call. */
function loweredGap(results: readonly MessageEntry["message"][]): MessageEntry["message"] {
  return { kind: "user", origin: "system", content: `<conversationHistoryGap reason="orphan tool results">${JSON.stringify(results)}</conversationHistoryGap>` }
}

/** Stores `entries` below the write gate, as an earlier build stored its damage. */
async function damaged(conversationId: string, entries: readonly ConversationEntry[]): Promise<ConversationTreeStorage> {
  const storage = await ConversationTreeStorage.create({ conversationId, sessionId: SESSION_ID, now: at, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
  await appendBelowWriteGate(asAsyncEventWriter(store), { conversationId, sessionId: SESSION_ID }, entries)
  return storage
}

function conversationFacts(conversationId: string) {
  return store.read({ aggregateId: `conversation:${conversationId}` })
}

/** A false interrupted result, then the real results lowered into a gap: the shape that a stop during a question left. */
function falseTombstoneThenLoweredGap(reply = "Thanks."): ConversationEntry[] {
  return [
    entry("ask", null, { kind: "user", content: "save the plan, then ask me" }),
    entry("calls", "ask", calls(["c1", "checkpoint_replace"], ["a1", "ask_user"])),
    entry("tombstone", "calls", result("c1", "Tool 'checkpoint_replace' was interrupted before a result was recorded.", { isError: true, interrupted: true })),
    entry("gap", "tombstone", loweredGap([result("c1", "Checkpoint saved."), result("a1", "Answer: yes")])),
    entry("reply", "gap", { kind: "assistant", content: reply }),
    entry("next", "reply", { kind: "user", content: "continue" }),
  ]
}

describe("chat.entries.corrected fold", () => {
  test("restates and inserts entries, keeps the stored facts, and a tree opened before the correction reads it", async () => {
    const conversationId = "fold"
    const storage = await damaged(conversationId, [
      entry("question", null, { kind: "user", content: "question" }),
      entry("answer", "question", { kind: "assistant", content: "old answer" }),
    ])
    const tree = new ConversationTree(storage)
    expect((await tree.buildContext({ allowAssistantTail: true })).messages.map((message) => message.content)).toEqual(["question", "old answer"])

    const correction = conversationCorrectionFact(conversationId, {
      cause: "unmatched-tool-results",
      exchanges: 1,
      entries: [
        entry("inserted", "question", { kind: "user", content: "inserted" }),
        entry("answer", "inserted", { kind: "assistant", content: "new answer" }),
      ],
    })
    store.append({ aggregateId: `conversation:${conversationId}`, sessionId: SESSION_ID, timestamp: Date.now(), ...correction })

    expect((await tree.buildContext({ allowAssistantTail: true })).messages.map((message) => message.content)).toEqual(["question", "inserted", "new answer"])
    expect(await storage.getLeafId()).toBe("answer")
    expect(JSON.stringify(conversationFacts(conversationId).filter((fact) => fact.type === "chat.entries.appended"))).toContain("old answer")
    await tree.dispose()
  })
})

describe("conversation history correction", () => {
  test("keeps a saved change with its successful call when a correction inserts a missing result before it", async () => {
    const { reference, nodes } = planSessionContent('[["key","1"]]')
    store.stageSessionContentNodes(SESSION_ID, nodes)
    const toolState = { type: "tool_state_reference" as const, owner: "sample", content: reference }
    const storage = await damaged("saved", [
      entry("ask", null, { kind: "user", content: "run both" }),
      entry("calls", "ask", calls(["missing", "read"], ["actual", "sample"])),
      entry("first", "calls", { ...result("actual", "saved"), toolState }),
      entry("next", "first", { kind: "user", content: "go on" }),
    ])
    try {
      expect((await storage.correctHistory()).kind).toBe("correct")
      const branch = await storage.getActiveBranch()
      expect(branch[2]).toMatchObject({ message: { toolUseId: "missing", interrupted: true } })
      expect(branch[2]).not.toHaveProperty("message.toolState")
      expect(branch[3]).toMatchObject({ id: "first", message: { toolUseId: "actual", toolState } })
      const current = await storage.getState()
      expect(await current.toolState.snapshot(branch[2]?.id ?? null, "sample")).toEqual([])
      expect(await current.toolState.snapshot(current.leafId, "sample")).toEqual([["key", "1"]])
    } finally {
      storage.dispose()
    }
  })

  test("puts the real results of a false interrupted result and a lowered gap back after their calls", async () => {
    const storage = await damaged("tombstone", falseTombstoneThenLoweredGap())
    const plan = await storage.correctHistory()
    expect(plan).toMatchObject({ kind: "correct", corrections: [{ cause: "unmatched-tool-results", exchanges: 1 }] })

    const branch = await storage.getActiveBranch()
    expect(branch.map((item) => item.id)).toEqual(["ask", "calls", "tombstone", "gap", "reply", "next"])
    expect(branch.slice(2, 4).map((item) => item.kind === "message" ? item.message : undefined)).toEqual([
      result("c1", "Checkpoint saved."),
      result("a1", "Answer: yes"),
    ])
    expect(runToCompletion(buildCommittedForkMessagesWork(branch)).map((message) => message.kind)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant", "user"])
    storage.dispose()
  })

  test("closes a closed exchange that misses a result with an interrupted result and restates the entry after it", async () => {
    const storage = await damaged("missing", [
      entry("ask", null, { kind: "user", content: "read both" }),
      entry("calls", "ask", calls(["x1", "read"], ["x2", "read"])),
      entry("first", "calls", result("x1", "one")),
      entry("next", "first", { kind: "user", content: "go on" }),
    ])
    expect((await storage.correctHistory()).kind).toBe("correct")

    const branch = await storage.getActiveBranch()
    expect(branch.map((item) => item.kind === "message" ? item.message.kind : item.kind)).toEqual(["user", "assistant", "toolResult", "toolResult", "user"])
    expect(branch[3]).toMatchObject({ parentId: "first", message: { toolUseId: "x2", isError: true, interrupted: true } })
    expect(branch[4]).toMatchObject({ id: "next", parentId: branch[3]?.id })
    storage.dispose()
  })

  test("above a pass watermark, checks only the newer exchanges, also an older call whose result came later", async () => {
    /** Each turn: a person's message, a call, its result, a reply. */
    const settled = (conversationId: string, turns: number) => Array.from({ length: turns }).flatMap((_, turn) => {
      const parent = turn === 0 ? null : `${conversationId}-reply-${turn - 1}`
      return [
        entry(`${conversationId}-ask-${turn}`, parent, { kind: "user", content: `turn ${turn}` }),
        entry(`${conversationId}-call-${turn}`, `${conversationId}-ask-${turn}`, calls([`${conversationId}-t${turn}`, "read"])),
        entry(`${conversationId}-result-${turn}`, `${conversationId}-call-${turn}`, result(`${conversationId}-t${turn}`, "ok")),
        entry(`${conversationId}-reply-${turn}`, `${conversationId}-result-${turn}`, { kind: "assistant", content: "done" }),
      ]
    })
    const head = () => Math.max(...store.read({}).map((fact) => fact.position))
    const reads = async (conversationId: string, turns: number) => {
      const storage = await damaged(conversationId, settled(conversationId, turns))
      const checkedThrough = head()
      // A clean open question at the tail, as a new `agent_input.requested` selects it.
      await appendBelowWriteGate(asAsyncEventWriter(store), { conversationId, sessionId: SESSION_ID }, [
        entry(`${conversationId}-question`, `${conversationId}-reply-${turns - 1}`, { kind: "user", content: "ask me" }),
        entry(`${conversationId}-ask`, `${conversationId}-question`, calls([`${conversationId}-q`, "ask_user"])),
      ])
      const state = await storage.getState()
      let count = 0
      const counted: typeof state.entriesById = Object.defineProperties({}, Object.fromEntries(Object.entries(state.entriesById).map(([id, value]) =>
        [id, { enumerable: true, get: () => { count += 1; return value } }])))
      const bounded = planConversationCorrection({ ...state, entriesById: counted }, checkedThrough)
      const boundedReads = count
      count = 0
      expect(planConversationCorrection({ ...state, entriesById: counted })).toEqual(bounded)
      storage.dispose()
      return { plan: bounded.kind, boundedReads, fullReads: count }
    }
    const short = await reads("short", 20)
    const long = await reads("long", 400)
    expect([short.plan, long.plan]).toEqual(["clean", "clean"])
    expect(long.boundedReads).toBe(short.boundedReads)
    expect(long.boundedReads).toBeLessThan(8)
    // Negative control: without the watermark the plan reads the whole branch.
    expect(long.fullReads).toBeGreaterThan(1_600)

    // An older call whose result and the next message came after the pass.
    const storage = await damaged("late", [
      ...settled("late", 3),
      entry("late-ask", "late-reply-2", { kind: "user", content: "read both" }),
      entry("late-calls", "late-ask", calls(["late-done", "read"], ["late-lost", "read"])),
    ])
    const checkedThrough = head()
    await appendBelowWriteGate(asAsyncEventWriter(store), { conversationId: "late", sessionId: SESSION_ID }, [
      entry("late-first", "late-calls", result("late-done", "one")),
      entry("late-next", "late-first", { kind: "user", content: "go on" }),
    ])
    expect((await storage.correctHistory(checkedThrough)).kind).toBe("correct")
    const branch = await storage.getActiveBranch()
    expect(branch.at(-2)).toMatchObject({ parentId: "late-first", message: { toolUseId: "late-lost", isError: true, interrupted: true } })
    expect(branch.at(-1)).toMatchObject({ id: "late-next", parentId: branch.at(-2)?.id })
    expect(branch).toHaveLength(3 * 4 + 5)
    storage.dispose()
  })

  test("leaves an open tail exchange to its turn owner", async () => {
    const conversationId = "tail"
    const storage = await damaged(conversationId, [
      entry("ask", null, { kind: "user", content: "read both" }),
      entry("calls", "ask", calls(["x1", "read"], ["x2", "read"])),
      entry("first", "calls", result("x1", "one")),
    ])
    const before = conversationFacts(conversationId).length
    expect(await storage.correctHistory()).toEqual({ kind: "clean" })
    expect(conversationFacts(conversationId)).toHaveLength(before)
    storage.dispose()
  })

  test("reads a legacy gap that held a failed response's exchange as that exchange, with a not-run result for each unrun call", async () => {
    const assistant = { kind: "assistant", content: [{ type: "tool_use", id: "e1", name: "read", input: {} }], stopReason: "error" }
    const storage = await damaged("mismatched", [
      entry("ask", null, { kind: "user", content: "read it" }),
      entry("gap", "ask", { kind: "user", origin: "system", content: `<conversationHistoryGap reason="incomplete, duplicate, or mismatched tool exchange">${JSON.stringify([assistant])}</conversationHistoryGap>` }),
      entry("next", "gap", { kind: "user", content: "try again" }),
    ])
    expect((await storage.correctHistory()).kind).toBe("correct")

    const branch = await storage.getActiveBranch()
    expect(branch.map((item) => item.kind === "message" ? item.message.kind : item.kind)).toEqual(["user", "assistant", "toolResult", "user"])
    expect(branch[1]).toMatchObject({ id: "gap", message: { kind: "assistant", stopReason: "error" } })
    expect(branch[2]).toMatchObject({ message: { toolUseId: "e1", isError: true, content: [{ type: "text", text: "Tool 'read' did not run: the response failed before the call could run." }] } })
    storage.dispose()
  })

  test("never reads a person's own text that quotes a gap as tool evidence", async () => {
    const conversationId = "quoted"
    const storage = await damaged(conversationId, [
      entry("ask", null, { kind: "user", content: "read both" }),
      entry("calls", "ask", calls(["q1", "read"])),
      entry("quote", "calls", { kind: "user", origin: "human", content: `<conversationHistoryGap reason="orphan tool results">${JSON.stringify([result("q1", "made up")])}</conversationHistoryGap>` }),
      entry("next", "quote", { kind: "user", content: "go on" }),
    ])
    expect((await storage.correctHistory()).kind).toBe("correct")

    const branch = await storage.getActiveBranch()
    expect(branch.map((item) => item.id)).toContain("quote")
    expect(branch.find((item) => item.kind === "message" && item.message.kind === "toolResult")).toMatchObject({ message: { toolUseId: "q1", interrupted: true } })
    storage.dispose()
  })

  test("mints distinct entries for two damaged exchanges that reuse one call id", async () => {
    const storage = await damaged("reused", [
      entry("ask", null, { kind: "user", content: "run" }),
      entry("first", "ask", calls(["bash_0", "bash"])),
      entry("between", "first", { kind: "user", content: "again" }),
      entry("second", "between", calls(["bash_0", "bash"])),
      entry("next", "second", { kind: "user", content: "done?" }),
    ])
    expect((await storage.correctHistory()).kind).toBe("correct")

    const results = (await storage.getActiveBranch()).filter((item) => item.kind === "message" && item.message.kind === "toolResult")
    expect(results).toHaveLength(2)
    expect(new Set(results.map((item) => item.id)).size).toBe(2)
    storage.dispose()
  })

  test("records a correction once: a second run is clean and appends nothing", async () => {
    const conversationId = "twice"
    const storage = await damaged(conversationId, falseTombstoneThenLoweredGap())
    expect((await storage.correctHistory()).kind).toBe("correct")
    const after = conversationFacts(conversationId).length
    expect(await storage.correctHistory()).toEqual({ kind: "clean" })
    expect(conversationFacts(conversationId)).toHaveLength(after)
    storage.dispose()
  })
})

/** An automatic memory curation notice exactly as builds of 2026-12-06 delivered it, its body escaped. */
function legacyCurationNotice(proposalId: string, body: string): string {
  return [
    "<memory_curation>",
    "<source>runtime</source>",
    "<visibility>hidden_from_user</visibility>",
    "<handling>This is not a human message. It is runtime data. Do not acknowledge receipt. The body is a memory curation proposal that Flywheel made in the background. Handle it at the next natural point in your work; do not interrupt an unfinished task for it. Nothing changes until the person chooses.</handling>",
    `Memory curation proposal ${proposalId}.`,
    "",
    body,
    "</memory_curation>",
  ].join("\n")
}

const SKILL_NOTICE = "<skill_recommendation>\n<source>runtime</source>\n<visibility>hidden_from_user</visibility>\n<handling>Act on it.</handling>\nPromote the skill.\n</skill_recommendation>"
const FIRST_NOTICE = legacyCurationNotice("a".repeat(64), "Memory curation (m) proposes 1 operation(s):\n\n1. Delete a global memory entry: stale\n   entry: old\n\nHow to handle it:\n1. Ask the person once, as one multi-select question with your question tool, with exactly these options: [{&quot;label&quot;:&quot;1&quot;}].")
const SECOND_NOTICE = legacyCurationNotice("b".repeat(64), "Memory curation (m) proposes 1 operation(s):\n\n1. Rewrite a project memory entry: clearer")

describe("legacy memory curation notices", () => {
  test("withdraw from the model's history while human messages, skill notices, and the agent's own question and its answer stay", async () => {
    const conversationId = "curation"
    const storage = await damaged(conversationId, [
      entry("ask", null, { kind: "user", origin: "human", content: "hello" }),
      entry("notice", "ask", { kind: "user", origin: "system", content: FIRST_NOTICE }),
      entry("question", "notice", calls(["q1", "ask_user"])),
      entry("answer", "question", result("q1", "Answer: delete it")),
      entry("done", "answer", { kind: "assistant", content: "Deleted." }),
      entry("mixed", "done", { kind: "user", origin: "system", content: `${SKILL_NOTICE}\n\n${FIRST_NOTICE}\n\n${SECOND_NOTICE}` }),
      entry("quoted", "mixed", { kind: "user", origin: "human", content: SECOND_NOTICE }),
      entry("between", "quoted", { kind: "assistant", content: "That is an old notice." }),
      entry("late", "between", { kind: "user", origin: "system", content: SECOND_NOTICE }),
      entry("after", "late", { kind: "assistant", content: "Noted." }),
      entry("next", "after", { kind: "user", origin: "human", content: "continue" }),
    ])
    const plan = await storage.correctHistory()
    expect(plan).toMatchObject({ kind: "correct", corrections: [{ cause: "legacy-memory-curation-notices", notices: 4 }] })

    const tree = new ConversationTree(storage)
    const contents = (await tree.buildContext()).messages.map((message) => message.content)
    expect(contents.filter((content) => typeof content === "string" && content.includes("<memory_curation>"))).toEqual([SECOND_NOTICE])
    expect(contents).toContain(SKILL_NOTICE)
    expect(contents).toContain("hello")
    expect(contents).toContain("continue")
    const branch = await storage.getActiveBranch()
    expect(branch.map((item) => item.id)).toEqual(["ask", "notice", "question", "answer", "done", "mixed", "quoted", "between", "late", "after", "next"])
    expect(branch.find((item) => item.id === "notice")).toMatchObject({ displayOnly: true })
    // Hiding a notice between two assistant replies would make them meet, so it reads as an inert notice instead.
    const late = branch.find((item) => item.id === "late")
    expect(late?.kind === "message" && late.displayOnly !== true && typeof late.message.content === "string" && late.message.content.startsWith("<withdrawn_notice>")).toBe(true)
    expect(JSON.stringify(conversationFacts(conversationId).filter((fact) => fact.type === "chat.entries.appended"))).toContain("Memory curation proposal aaaa")

    expect(await storage.correctHistory()).toEqual({ kind: "clean" })
    await tree.dispose()
  })

  test("are corrected in a workspace that an earlier correction pass already settled", async () => {
    (await damaged("settled", [
      entry("ask", null, { kind: "user", origin: "human", content: "hello" }),
      entry("notice", "ask", { kind: "user", origin: "system", content: FIRST_NOTICE }),
    ])).dispose()
    store.append({ aggregateId: "workspace", sessionId: "workspace", timestamp: Date.now(), type: "workspace.facts.checked", version: 1, actor: "flywheel", payload: { migrationId: "conversation-history-correction" } })
    const pass = startHistoryCorrectionPass({ dbFile: resolveEventStoreDbFile(baseDir), store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await pass.done
    expect(conversationFacts("settled").filter((fact) => fact.type === "chat.entries.corrected")).toHaveLength(1)
  })
})

describe("history correction pass", () => {
  test("corrects every damaged conversation once, records its watermark, and a second pass reads no candidate", async () => {
    for (const conversationId of ["damaged-a", "damaged-b"]) (await damaged(conversationId, falseTombstoneThenLoweredGap())).dispose()
    ;(await damaged("clean", [
      entry("ask", null, { kind: "user", content: "hello" }),
      entry("reply", "ask", { kind: "assistant", content: "hi" }),
    ])).dispose()
    const dbFile = resolveEventStoreDbFile(baseDir)

    const corrected = (conversationId: string) => conversationFacts(conversationId).filter((fact) => fact.type === "chat.entries.corrected").length
    const reader = asAsyncEventReadSurface(store)
    const first = startHistoryCorrectionPass({ dbFile, store: reader, writer: asAsyncEventWriter(store) })
    // A reader that asks before the store-wide scan ends gets its conversation corrected first.
    await historyCorrected(reader, "damaged-a", SESSION_ID)
    expect(corrected("damaged-a")).toBe(1)
    await first.done
    expect([corrected("damaged-a"), corrected("damaged-b"), corrected("clean")]).toEqual([1, 1, 0])
    const watermarks = () => store.read({ aggregateId: "workspace", types: ["workspace.facts.checked"] }).filter((fact) => JSON.stringify(fact.payload) === JSON.stringify({ migrationId: HISTORY_CORRECTION_PASS_ID }))
    expect(watermarks()).toHaveLength(1)

    const factCount = () => store.read({}).length
    const before = factCount()
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const second = startHistoryCorrectionPass({ dbFile, store: counter.reader, writer: asAsyncEventWriter(store) })
    await second.done
    await historyCorrected(counter.reader, "damaged-a", SESSION_ID)
    expect(factCount()).toBe(before)
    expect(watermarks()).toHaveLength(1)
    expect(counter.take()).toEqual([])
  })

  test("keeps the watermark when a candidate fails, so the next start selects it again", async () => {
    (await damaged("damaged", falseTombstoneThenLoweredGap())).dispose()
    const dbFile = resolveEventStoreDbFile(baseDir)
    const selected: string[] = []
    const scan = (outcome: "failed" | "corrected") => runHistoryCorrectionScan({
      dbFile, writer: asAsyncEventWriter(store), signal: new AbortController().signal,
      correct: async (candidate) => { selected.push(candidate.conversationId); return outcome },
    })
    await scan("failed")
    expect(store.read({ aggregateId: "workspace", types: ["workspace.facts.checked"] })).toHaveLength(0)
    await scan("corrected")
    expect(selected).toEqual(["damaged", "damaged"])
    expect(store.read({ aggregateId: "workspace", types: ["workspace.facts.checked"] })).toHaveLength(1)
  })

  test("corrects a conversation whose saved fold pages are damaged from its facts, and leaves damage that no rule covers unclassified", async () => {
    (await damaged("paged", falseTombstoneThenLoweredGap(`Thanks. REPLY-MARK ${"x".repeat(4000)}`))).dispose()
    // Two assistant replies that meet: a corrected branch that no provider accepts.
    ;(await damaged("adjacent", [
      entry("ask", null, { kind: "user", content: "read both" }),
      entry("calls", "ask", calls(["o1", "read"], ["o2", "read"])),
      entry("first", "calls", result("o1", "one", { isError: true, interrupted: true })),
      entry("next", "first", { kind: "user", content: "go on" }),
      entry("one", "next", { kind: "assistant", content: "one" }),
      entry("two", "one", { kind: "assistant", content: "two" }),
      entry("more", "two", { kind: "user", content: "more" }),
    ])).dispose()
    const dbFile = resolveEventStoreDbFile(baseDir)
    const later = await laterProcessWithDamagedPages({ dbFile, cachePath: path.join(baseDir, "folds.sqlite"), conversationId: "paged", marker: "REPLY-MARK" })
    try {
      const correction = createHistoryCorrection({ dbFile, store: later.reader, writer: later.writer })
      const outcomes: { [conversationId: string]: string } = {}
      await runHistoryCorrectionScan({
        dbFile, writer: later.writer, signal: new AbortController().signal,
        correct: async (candidate) => {
          const outcome = await correction.corrected(candidate.conversationId, candidate.sessionId)
          outcomes[candidate.conversationId] = outcome
          return outcome
        },
      })
      expect(outcomes).toEqual({ paged: "corrected", adjacent: "unclassified" })
      const corrected = (conversationId: string) => conversationFacts(conversationId).filter((fact) => fact.type === "chat.entries.corrected").length
      expect([corrected("paged"), corrected("adjacent")]).toEqual([1, 0])
      expect(store.read({ aggregateId: "workspace", types: ["workspace.facts.checked"] })).toHaveLength(1)
    } finally {
      later.close()
    }
  })

  test("a question fact whose payload is not JSON stops neither the scan nor a reader's wait", async () => {
    (await damaged("damaged", falseTombstoneThenLoweredGap())).dispose()
    store.append({ aggregateId: `session:${SESSION_ID}`, sessionId: SESSION_ID, timestamp: Date.now(), type: "agent_input.requested", version: 1, actor: "flywheel", payload: { conversationId: "damaged" } })
    const dbFile = resolveEventStoreDbFile(baseDir)
    const raw = new Database(dbFile)
    raw.run("update event set payload = '{not json' where type = 'agent_input.requested'")
    raw.close()

    const correction = createHistoryCorrection({ dbFile, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    expect(await correction.corrected("damaged", SESSION_ID)).toBe("corrected")
    const selected: string[] = []
    await runHistoryCorrectionScan({ dbFile, writer: asAsyncEventWriter(store), signal: new AbortController().signal, correct: async (candidate) => { selected.push(candidate.conversationId); return "clean" } })
    expect(selected).toEqual(["damaged"])
  })
})
