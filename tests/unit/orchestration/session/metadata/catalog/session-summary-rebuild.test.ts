import { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Log } from "../../../../../../src/infra/diagnostics/log.js"
import { CorruptEventRowError, type AsyncEventReadSurface, type StoredFact } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { acquireSessionSummaryIndex, type SessionSummaryIndex } from "../../../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-index.js"
import { createdFact, linkedFact, memberCreated, sessionSummaryFact, usageFact } from "../../../../../fixtures/session-summary-history.js"
import { countStateRequests, factsRead } from "../../../../../helpers/state-requests.js"
import { dbFile, readyBudget, recorded, removeIndexDirectories, sourceFor, streamSummaryFact } from "../../_summary-index-fixtures.js"

afterEach(removeIndexDirectories)

const context = (position: number, sessionId: string) => sessionSummaryFact(position, sessionId, "model.context.measured", 1, { promptTokens: 250, contextWindow: 1_000, compactionTriggerTokens: 850 })
const duration = (position: number, sessionId: string, accumulatedActiveMs: number) => sessionSummaryFact(position, sessionId, "session.duration.recorded", 1, { accumulatedActiveMs })
const turn = (position: number, sessionId: string, totalCostUsd: number) => sessionSummaryFact(position, sessionId, "model.turn.completed", 1, { isError: false, totalCostUsd, billedCostUsd: totalCostUsd, usage: { input_tokens: totalCostUsd * 10, output_tokens: totalCostUsd } })
const edited = (position: number, sessionId: string) => sessionSummaryFact(position, sessionId, "file.changed", 4, { mutationId: `mutation-${position}`, operationId: "tool", origin: { kind: "tool_call", toolUseId: "tool" }, path: "x.ts", displayPath: "x.ts", changeKind: "modified", before: null, after: null, beforeAccess: null, afterAccess: null, lineStats: { added: 3, modified: 2, removed: 1 } })
const at = (fact: StoredFact, position: number): StoredFact => ({ ...fact, position, seq: position - 1, id: `fact-${position}` })

function alter(file: string, sql: string): void {
  const db = new Database(file)
  try { db.exec(sql) } finally { db.close() }
}

/** The exact totals of every requested session, before the rebuild ends. */
async function exactTotals(index: SessionSummaryIndex, sessionIds: readonly string[]) {
  const read = await index.waitForTotals(sessionIds, "now")
  expect(read.status).toBe("ready")
  return new Map(read.summaries)
}

const tasks = async (count = 20) => { for (let task = 0; task < count; task++) await Bun.sleep(0) }

/** The totals that an index states once it folded the whole history. */
async function finishedTotals(facts: readonly (StoredFact | CorruptEventRowError)[], sessionIds: readonly string[]) {
  const index = acquireSessionSummaryIndex(dbFile(), sourceFor(facts, 50).source, { shared: false })
  try {
    await index.replay()
    const read = await index.readImmediate(sessionIds)
    expect(read.status).toBe("ready")
    return new Map(read.summaries)
  } finally {
    await index.dispose()
  }
}

type PageRead = Parameters<AsyncEventReadSurface["readPage"]>

/** Only the durable index reads request details. Neither fold needs tool text. */
const ofWholeHistory = ([query]: PageRead): boolean => query.types?.includes("model.requested") === true
/** A page that a fold of open sessions reads: one of its launch tree, of its sessions, or of the facts stored since. */
const ofScopedFold = (page: PageRead): boolean => {
  const [query] = page
  return !ofWholeHistory(page) && (query.aggregateId !== undefined || query.aggregateIds !== undefined || query.types?.includes("session.child.linked") === true)
}

/** A source that records the pages read since the last `take`. */
function recordedPages(source: AsyncEventReadSurface) {
  let pages: PageRead[] = []
  return {
    source: { ...source, readPage(...args) { pages.push(args); return source.readPage(...args) } } satisfies AsyncEventReadSurface,
    take() { const taken = pages; pages = []; return taken },
  }
}

/** A source that holds the pages which `holds` names until the test releases them. */
function heldPages(source: AsyncEventReadSurface, holds: (page: PageRead) => boolean) {
  const release = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  return {
    source: {
      ...source,
      async readPage(...args) {
        if (holds(args)) {
          reached.resolve()
          await release.promise
        }
        return source.readPage(...args)
      },
    } satisfies AsyncEventReadSurface,
    release: release.resolve,
    reached: () => reached.promise,
  }
}

const heldHistory = (history: ReturnType<typeof sourceFor>) => heldPages(history.source, ofWholeHistory)

/** Whether the tables of the index wait for a rebuild. */
function marked(file: string): boolean {
  const db = new Database(file, { readonly: true })
  try { return db.query("select 1 from sqlite_master where name = 'session_summary_last_known'").get() !== null } finally { db.close() }
}

const LAST = { budget: { totalCost: 5, totalTokens: 220, contextPromptTokens: 250, contextPercent: 25, compactionTriggerTokens: 850 }, duration: { accumulatedActiveMs: 4_000 }, diffStats: { added: 3, modified: 2, removed: 1 }, averageGenerationTokensPerSecond: 50 }

function chatHistory(): StoredFact[] {
  return [
    createdFact(1, "chat", "chat"), createdFact(2, "child", "subagent", "chat"), usageFact(3, "chat", "one", 2), usageFact(4, "child", "two", 3),
    context(5, "chat"), duration(6, "chat", 4_000), edited(7, "chat"), streamSummaryFact(8, "chat", recorded(100, 2_000)), createdFact(9, "empty", "chat"),
  ]
}

/** The budget of a stored row as the generations before 16 wrote it. */
const EARLIER_BUDGET = `update session_summary_local set budget_json = json_set(json_remove(budget_json, '$.runnerBaseline', '$.hasCommittedUsage'), '$.streamBaselines', json('{}'), '$.committedUsageStreams', json('{"stream-one":true}'));`

/** An index whose tables this build does not know, behind the view that every generation states. */
const LATER_GENERATION = `drop view session_summary_totals; drop table session_summary_local;
  create table later_totals as select 'chat' session_id, 5.0 total_cost, 5.0 billed_cost, 0 price_unavailable, 220 total_tokens, 250 context_prompt_tokens,
    1000 context_window, 850 compaction_trigger_tokens, 4000 duration_ms, 3 diff_added, 2 diff_modified, 1 diff_removed, 100 generation_output_tokens, 2000.0 generation_duration_ms
    union all select 'empty', 0, 0, 0, 0, 0, 0, null, 0, null, null, null, 0, 0;
  create view session_summary_totals as select * from later_totals; pragma user_version = 99`

describe("last known totals of a session summary rebuild", () => {
  test.each([
    { writer: "generation 14 of v0.1.7", sql: `drop view session_summary_totals; ${EARLIER_BUDGET} pragma user_version = 14` },
    { writer: "generation 15", sql: `drop view session_summary_totals; ${EARLIER_BUDGET} pragma user_version = 15` },
    { writer: "a later generation that states its own view", sql: LATER_GENERATION },
  ])("an index of $writer shows its totals as updating until the rebuild replaces them, also after an interrupted rebuild", async ({ sql }) => {
    const file = dbFile()
    const facts = chatHistory()
    await readyBudget(file, facts, "chat")
    alter(file, sql)
    const history = sourceFor([...facts, usageFact(10, "chat", "three", 10)], 2)
    const interrupted = acquireSessionSummaryIndex(file, history.source, { shared: false, yieldToNextTask: async () => { interrupted.cancel() } })
    const first = await interrupted.readImmediate(["chat", "empty", "unknown"])
    expect(first.status).toBe("loading")
    expect(first.summaries.get("chat")).toMatchObject({ ...LAST, updating: true })
    expect(first.summaries.get("empty")).toMatchObject({ budget: { totalCost: 0 }, updating: true })
    expect(first.summaries.has("unknown")).toBe(false)
    await interrupted.dispose()
    // The next build also has another generation. The first rebuild did not finish.
    alter(file, "pragma user_version = 98")

    const index = acquireSessionSummaryIndex(file, history.source, { shared: false })
    try {
      expect((await index.readImmediate(["chat"])).summaries.get("chat")).toMatchObject({ ...LAST, updating: true })
      await index.replay()
      const read = await index.readImmediate(["chat"])
      expect(read.status).toBe("ready")
      expect(read.summaries.get("chat")).toMatchObject({ ...LAST, budget: { ...LAST.budget, totalCost: 15, totalTokens: 330 } })
      expect(read.summaries.get("chat")?.updating).toBeUndefined()
    } finally {
      await index.dispose()
    }
  })

  test("a session whose budget an error withholds has no last known totals, and a damaged index keeps none", async () => {
    const damage = new CorruptEventRowError({ aggregateId: "session:child", seq: 9, type: "model.usage.measured", version: 6, timestamp: 10, actor: "provider", sessionId: "child", eventId: "corrupt-10", position: 10, rawPayload: "{" }, "invalid JSON")
    const facts = [...chatHistory(), damage]
    for (const { sql, known } of [
      { sql: "pragma user_version = 15", known: ["empty"] },
      { sql: "update session_summary_watermark set position = -1", known: [] },
      { sql: "drop table session_summary_edge", known: [] },
    ]) {
      const file = dbFile()
      await readyBudget(file, facts, "chat")
      alter(file, sql)
      const index = acquireSessionSummaryIndex(file, sourceFor(facts).source, { shared: false, rebuilds: false })
      try {
        const read = await index.readImmediate(["chat", "child", "empty"])
        expect(read.status).toBe("loading")
        expect([...read.summaries.keys()]).toEqual(known)
      } finally {
        await index.dispose()
      }
    }
  })

  test("an index of this generation without the view gets it with no rebuild", async () => {
    const file = dbFile()
    const facts = chatHistory()
    await readyBudget(file, facts, "chat")
    alter(file, "drop view session_summary_totals")
    const counter = countStateRequests(sourceFor(facts).source)
    const index = acquireSessionSummaryIndex(file, counter.reader, { shared: false })
    try {
      expect((await index.readImmediate(["chat"])).status).toBe("ready")
      expect(counter.take().filter((request) => request.method === "readPage")).toEqual([])
    } finally {
      await index.dispose()
    }
    const db = new Database(file, { readonly: true })
    try {
      expect(db.query<{ total_cost: number }, []>("select total_cost from session_summary_totals where session_id = 'chat'").get()?.total_cost).toBe(5)
    } finally {
      db.close()
    }
  })

  test("an index with nothing to rebuild leaves no rebuild behind, whichever process opens it", async () => {
    for (const rebuilds of [true, false]) {
      const file = dbFile()
      const history = sourceFor([])
      const index = acquireSessionSummaryIndex(file, history.source, { shared: false, rebuilds })
      try {
        expect((await index.readImmediate(["chat"])).status).toBe("ready")
        expect(marked(file)).toBe(false)
        history.append(...chatHistory())
        await index.replay()
        expect((await index.readImmediate(["chat"])).summaries.get("chat")).toMatchObject({ budget: { totalCost: 5 } })
      } finally {
        await index.dispose()
      }
    }
  })

  test("a process that is behind neither ends nor repeats the rebuild of another one", async () => {
    // Its position capture runs again while another process empties the index.
    const emptied = dbFile()
    const facts = chatHistory()
    await readyBudget(emptied, facts, "chat")
    alter(emptied, "create table session_summary_last_known (session_id text primary key)")
    const positions = [8, 9]
    const behind = acquireSessionSummaryIndex(emptied, {
      ...sourceFor(facts).source,
      async capturePosition() {
        const position = positions.shift() ?? 9
        if (position === 9 && positions.length === 0) alter(emptied, "update session_summary_watermark set position = 0")
        return position
      },
    }, { shared: false, rebuilds: false })
    try {
      await behind.replay()
      expect(marked(emptied)).toBe(true)
    } finally {
      await behind.dispose()
    }
  })

  test("a rebuild records its start with the totals it kept, its end, and each open session", async () => {
    const file = dbFile()
    const facts = chatHistory()
    await readyBudget(file, facts, "chat")
    alter(file, "pragma user_version = 15")
    using info = spyOn(Log.create({ service: "session-summary-index" }), "info").mockImplementation(() => {})
    const held = heldHistory(sourceFor(facts, 100))
    const index = acquireSessionSummaryIndex(file, held.source, { shared: false })
    try {
      const listing = index.waitForTotals(["empty", "child"], "rebuilt")
      await index.waitForTotals(["chat"], "now")
      held.release()
      await listing
      await index.replay()
      const durationMs: unknown = expect.any(Number)
      expect(info.mock.calls).toEqual([
        ["session summary rebuild started", { cause: "generation", foundGeneration: 15, wantedGeneration: 17, lastKnownTotals: 3 }],
        ["session launch tree read for the totals of open sessions", { facts: 3, throughPosition: 9, durationMs }],
        ["open session totals recalculated", { sessionId: "chat", descendants: 1, facts: 6, throughPosition: 9, durationMs }],
        ["session summary rebuild finished", { facts: 9, fromPosition: 0, throughPosition: 9, durationMs }],
      ])
    } finally {
      held.release()
      await index.dispose()
    }
  })
})

describe("scoped totals during a session summary rebuild", () => {
  /** Two chats with a workflow run, nested subagents, a fork, and cumulative
   *  turn totals. */
  function familyHistory(): StoredFact[] {
    const registered = sessionSummaryFact(0, "run", "workflow.run.registered", 1, {
      settings: { workflowDefinitionId: "demo", label: "Run", createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", roleAssignments: { defaults: {}, overrides: {} } },
      request: "Work", launchedFrom: { parentSessionId: "root", conversationId: "root-conversation", toolUseId: "launch" },
    })
    return [
      createdFact(0, "root", "chat"),
      { ...registered, aggregateId: "workflow:run" },
      memberCreated("member", "run", "root"), linkedFact(0, "root", "member"),
      createdFact(0, "nested", "subagent", "member"), linkedFact(0, "member", "nested"),
      usageFact(0, "member", "member", 3), usageFact(0, "nested", "nested", 5),
      { ...usageFact(0, "run", "review", 7), aggregateId: "workflow:run" },
      createdFact(0, "fork", "chat", "root"), linkedFact(0, "root", "fork"), usageFact(0, "fork", "fork", 100),
      createdFact(0, "other", "chat"), createdFact(0, "agent", "subagent", "other"), turn(0, "agent", 2), turn(0, "agent", 6), turn(0, "agent", 1), usageFact(0, "other", "other", 13),
      usageFact(0, "late", "late", 17), createdFact(0, "late", "subagent"),
      ...["root", "other", "member"].flatMap((id, index) => [context(0, id), duration(0, id, 1_000 * (index + 1)), edited(0, id), streamSummaryFact(0, id, recorded(100, 1_000 + index))]),
    ].map((fact, index) => at(fact, index + 1))
  }
  const FAMILY = ["root", "other", "fork", "member", "nested", "agent", "late"]

  test("equal the finished index for every kind of descendant and stay equal while the sessions work", async () => {
    const facts = familyHistory()
    const history = sourceFor(facts, 3)
    const index = acquireSessionSummaryIndex(dbFile(), history.source, { shared: false, rebuilds: false })
    const append = (...next: StoredFact[]) => {
      for (const fact of next) {
        const placed = at(fact, facts.length + 1)
        facts.push(placed)
        history.append(placed)
      }
    }
    try {
      const first = await exactTotals(index, FAMILY)
      expect(first).toEqual(await finishedTotals(facts, FAMILY))
      expect(first.get("root")).toMatchObject({ budget: { totalCost: 15 } })
      // The late child worked before a held chat counted it, and in the same
      // step as its link.
      append(
        usageFact(0, "nested", "nested-2", 19), usageFact(0, "late", "late-2", 23), linkedFact(0, "other", "late"), usageFact(0, "late", "late-3", 29),
        createdFact(0, "leaf", "subagent", "late"), usageFact(0, "leaf", "leaf", 31), turn(0, "agent", 9), duration(0, "root", 9_000), edited(0, "root"), streamSummaryFact(0, "root", recorded(10, 10)),
        usageFact(0, "stranger", "stranger", 1_000),
      )
      expect(await exactTotals(index, FAMILY)).toEqual(await finishedTotals(facts, FAMILY))
    } finally {
      await index.dispose()
    }
  })

  test("the process that does not own the rebuild reads no page of it, folds nothing for a listing, and hears of its end", async () => {
    const file = dbFile()
    const facts = familyHistory()
    const history = sourceFor(facts, 3)
    const reads = recordedPages(history.source)
    const executor = acquireSessionSummaryIndex(file, reads.source, { shared: false, rebuilds: false, rebuildCheckMs: 1 })
    try {
      // A listing of one session waits as a longer one does.
      const listings = [executor.waitForTotals(FAMILY, "rebuilt"), executor.waitForTotals(["root"], "rebuilt")]
      await executor.replay()
      await tasks()
      expect(reads.take()).toEqual([])
      const scoped = await exactTotals(executor, FAMILY)
      expect(reads.take().filter(ofWholeHistory)).toEqual([])

      const account = acquireSessionSummaryIndex(file, history.source, { shared: false })
      try { await account.replay() } finally { await account.dispose() }
      for (const listing of listings) expect((await listing).status).toBe("ready")
      expect(await executor.readImmediate(FAMILY)).toEqual({ status: "ready", throughPosition: facts.length, summaries: scoped })
    } finally {
      await executor.dispose()
    }
  })

  test("a wait for the end of the rebuild starts no fold in the owner either, and stops with its consumer", async () => {
    const held = heldHistory(sourceFor(familyHistory(), 100))
    const reads = recordedPages(held.source)
    const index = acquireSessionSummaryIndex(dbFile(), reads.source, { shared: false })
    try {
      const listing = index.waitForTotals(["root"], "rebuilt")
      await held.reached()
      await tasks()
      expect(reads.take().filter(ofScopedFold)).toEqual([])
      held.release()
      expect((await listing).status).toBe("ready")
    } finally {
      held.release()
      await index.dispose()
    }
    const waiting = acquireSessionSummaryIndex(dbFile(), sourceFor(familyHistory()).source, { shared: false, rebuilds: false })
    const listing = waiting.waitForTotals(["root"], "rebuilt")
    await tasks()
    await waiting.dispose()
    expect((await listing).status).toBe("loading")
  })

  test("an immediate read answers the last exact totals without a mark or a wait, while new facts, a failed read, and another session's fold are in progress", async () => {
    const facts = familyHistory()
    const history = sourceFor(facts, 100)
    let page: (read: PageRead) => Promise<void> = async () => {}
    const index = acquireSessionSummaryIndex(dbFile(), { ...history.source, async readPage(...args) { await page(args); return history.source.readPage(...args) } }, { shared: false, rebuilds: false })
    const shown = async () => {
      const read = await index.readImmediate(["root"])
      expect(read.status).toBe("loading")
      expect(read.summaries.get("root")?.updating).toBeUndefined()
      return read.summaries.get("root")?.budget?.totalCost
    }
    try {
      await exactTotals(index, ["root"])
      expect(await shown()).toBe(15)
      history.append(at(usageFact(0, "root", "later", 4), facts.length + 1))
      const blocked = Promise.withResolvers<void>()
      page = async (read) => { if (ofScopedFold(read)) await blocked.promise }
      const other = index.waitForTotals(["other"], "now")
      expect(await shown()).toBe(15)
      await tasks()
      expect(await shown()).toBe(15)
      page = async (read) => { if (ofScopedFold(read)) throw new Error("disk read failed") }
      blocked.reject(new Error("disk read failed"))
      await expect(other).rejects.toThrow("disk read failed")
      expect(await shown()).toBe(15)
      page = async () => {}
      expect((await exactTotals(index, ["root"])).get("root")?.budget?.totalCost).toBe(19)
      expect(await shown()).toBe(19)
    } finally {
      await index.dispose()
    }
  })

  test.each([1, 2, 3])("an index that stops while its position capture %d runs reads no page after it", async (stopsAt) => {
    const history = sourceFor(familyHistory())
    let captures = 0
    const reads = recordedPages(history.source)
    const index = acquireSessionSummaryIndex(dbFile(), {
      ...reads.source,
      async capturePosition() {
        if (++captures === stopsAt) {
          index.cancel()
          reads.take()
        }
        await Bun.sleep(0)
        return history.source.capturePosition()
      },
    }, { shared: false, rebuilds: false })
    await index.waitForTotals(["root"], "now")
    await index.dispose()
    if (captures >= stopsAt) expect(reads.take()).toEqual([])
  })

  test("a rebuild that ends ends the folds of open sessions, in its owner and in a process that hears of it", async () => {
    const file = dbFile()
    const facts = familyHistory()
    // A page that uses up its time budget ends in parts, and between two parts the replay waits for the fold that this
    // case holds back. The clock stands still, so the page ends the rebuild in one part on a slow machine too.
    using _clock = spyOn(performance, "now").mockReturnValue(performance.now())
    for (const rebuilds of [true, false]) {
      const history = sourceFor(facts, 100)
      const whole = heldPages(history.source, ofWholeHistory)
      const scoped = heldPages(whole.source, ([query]) => query.aggregateId !== undefined || query.aggregateIds !== undefined)
      const reads = recordedPages(scoped.source)
      const index = acquireSessionSummaryIndex(rebuilds ? dbFile() : file, reads.source, { shared: false, rebuilds })
      try {
        const replay = rebuilds ? index.replay() : undefined
        if (rebuilds) await whole.reached()
        const open = index.waitForTotals(["root"], "now")
        await scoped.reached()
        whole.release()
        if (replay) await replay
        else {
          const account = acquireSessionSummaryIndex(file, sourceFor(facts, 100).source, { shared: false })
          try { await account.replay() } finally { await account.dispose() }
        }
        expect((await index.readImmediate(["root"])).status).toBe("ready")
        reads.take()
        scoped.release()
        const read = await open
        expect([read.status, read.summaries.get("root")?.budget?.totalCost]).toEqual(["ready", 15])
        await tasks()
        expect(reads.take()).toEqual([])
      } finally {
        whole.release()
        scoped.release()
        await index.dispose()
      }
    }
  })

  test("the replay waits for the first fold of an open session and never for a later one", async () => {
    const facts = familyHistory()
    const history = sourceFor(facts, 4)
    const first = heldPages(history.source, ([query]) => query.aggregateId === "session:other" || query.aggregateIds?.includes("session:other") === true)
    const later = heldPages(first.source, (page) => ofScopedFold(page) && page[2] === facts.length)
    const reads = recordedPages(later.source)
    const wholePages = () => reads.take().filter(ofWholeHistory).length
    const index = acquireSessionSummaryIndex(dbFile(), reads.source, { shared: false })
    try {
      const open = index.waitForTotals(["other"], "now")
      const replay = index.replay()
      await first.reached()
      await tasks()
      wholePages()
      await tasks()
      expect(wholePages()).toBe(0)
      first.release()
      await open
      history.append(at(usageFact(0, "other", "later", 4), facts.length + 1))
      const refresh = index.waitForTotals(["other"], "now")
      await later.reached()
      await replay
      later.release()
      expect((await refresh).summaries.get("other")?.budget?.totalCost).toBeGreaterThan(0)
    } finally {
      first.release()
      later.release()
      await index.dispose()
    }
  })

  test("the first fold of a session with many descendants reads them in groups", async () => {
    const facts = [createdFact(1, "chat", "chat"), ...Array.from({ length: 120 }, (_, child) => [createdFact(0, `child-${child}`, "subagent", "chat"), usageFact(0, `child-${child}`, `use-${child}`)]).flat()].map((fact, index) => at(fact, index + 1))
    const reads = recordedPages(sourceFor(facts, 1_000).source)
    const index = acquireSessionSummaryIndex(dbFile(), reads.source, { shared: false, rebuilds: false })
    try {
      expect((await exactTotals(index, ["chat"])).get("chat")?.budget?.totalCost).toBe(240)
      expect(reads.take().length).toBeLessThan(120 / 4)
    } finally {
      await index.dispose()
    }
  })

  test("one new fact costs work bounded by it, whatever the subtree, the held sessions, and the history", async () => {
    const USAGE = usageFact(0, "child-0-0", "new", 7)
    async function costOfOneFact(held: number, children: number, fact: StoredFact = USAGE) {
      const facts: StoredFact[] = []
      const add = (stored: StoredFact) => { facts.push(at(stored, facts.length + 1)) }
      for (let chat = 0; chat < held; chat++) {
        add(createdFact(0, `chat-${chat}`, "chat"))
        for (let child = 0; child < children; child++) {
          add(createdFact(0, `child-${chat}-${child}`, "subagent", `chat-${chat}`))
          for (let use = 0; use < 3; use++) add(usageFact(0, `child-${chat}-${child}`, `use-${chat}-${child}-${use}`))
        }
      }
      const history = sourceFor(facts, 10_000)
      const counter = countStateRequests(history.source)
      const index = acquireSessionSummaryIndex(dbFile(), counter.reader, { shared: false, rebuilds: false })
      try {
        for (let chat = 0; chat < held; chat++) await index.waitForTotals([`chat-${chat}`], "now")
        counter.take()
        history.append(at(fact, facts.length + 1))
        // Each statement over the tables in memory is prepared or found again through `query`.
        using statements = spyOn(Database.prototype, "query")
        const read = await index.waitForTotals(["chat-0"], "now")
        const requests = counter.take()
        expect(read.summaries.get("chat-0")?.budget?.totalCost).toBe(children * 6 + (fact === USAGE ? 7 : 0))
        return { requests: requests.length, pages: requests.filter(({ method }) => method === "readPage").length, facts: factsRead(requests), statements: statements.mock.calls.length }
      } finally {
        await index.dispose()
      }
    }
    const few = await costOfOneFact(1, 1)
    expect(few).toMatchObject({ pages: 1, facts: 1 })
    expect(await costOfOneFact(12, 15)).toEqual(few)
    // A launch elsewhere, and one into a tree that is held, each cost the launched session alone.
    const elsewhere = createdFact(0, "stranger", "subagent", "nobody")
    const unrelated = await costOfOneFact(1, 1, elsewhere)
    expect(unrelated).toMatchObject({ pages: 1, facts: 1 })
    expect(await costOfOneFact(12, 15, elsewhere)).toEqual(unrelated)
    const inside = createdFact(0, "late", "subagent", "child-0-0")
    const into = await costOfOneFact(1, 1, inside)
    expect(into).toMatchObject({ pages: 2, facts: 1 })
    expect(await costOfOneFact(12, 15, inside)).toEqual(into)
  })
})
