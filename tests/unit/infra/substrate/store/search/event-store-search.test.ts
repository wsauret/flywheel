import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { Database, Statement } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { openEventSearch, type EventTypeSummary } from "../../../../../../src/infra/substrate/store/search/event-store-search"
import type { StoredFact } from "../../../../../../src/infra/substrate/store/event-store-types"
import { searchEvents, rowTimestamp, rowType } from "../../../../../../src/infra/substrate/store/search/event-search"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store"
import { buildRequestIndex, REQUEST_ID_EXPRESSION } from "../../../../../../src/infra/substrate/store/sqlite-event-store-core"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths"
import { extractContent } from "../../../../../../src/infra/substrate/runtime-facts/tool-content"
import * as debugLog from "../../../../../../src/infra/diagnostics/debug-log"
import { formatEventSearchMatch } from "../../../../../../src/cli/events/event-search-format"
import { promptAssembled, section } from "../../../../../helpers/shared-prompt-facts"
import { DAMAGED_CONTENT, storeFrames } from "../../../../../helpers/stored-content"
import { projectStateDir } from "../../../../../../src/infra/platform/files/project-state-directory.js"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function workspace() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "event-store-search-"))
  roots.push(baseDir)
  const dbPath = resolveEventStoreDbFile(projectStateDir(baseDir))
  return { baseDir, dbPath, store: createSqliteEventStore(dbPath) }
}

function append(
  store: ReturnType<typeof createSqliteEventStore>,
  timestamp: number,
  options: { type?: string; sessionId?: string; actor?: string; payload?: StoredFact["payload"] } = {},
) {
  return store.append({
    aggregateId: "search-test",
    type: options.type ?? "target.note",
    version: 1,
    timestamp,
    actor: options.actor ?? "actor",
    sessionId: options.sessionId ?? "session",
    payload: options.payload ?? { marker: `acquired-${timestamp}` },
  })
}

describe("incremental event-store search", () => {
  it("binds metadata predicates and acquires only the default or requested number of rows", () => {
    const { baseDir, store } = workspace()
    for (let i = 0; i < 200; i++) append(store, 200 - i)
    append(store, 100, { type: "other.type" })
    append(store, 100, { sessionId: "other-session" })
    append(store, 100, { actor: "other-actor" })
    store.close()
    const window = { stateDir: projectStateDir(baseDir), untilTimestamp: 81 }
    const all = searchEvents({ ...window, limit: 0 }).matches
    expect(all).toHaveLength(81)
    expect(searchEvents(window).matches).toEqual(all.slice(0, 80))

    const querySpy = spyOn(Database.prototype, "query")
    const allSpy = spyOn(Statement.prototype, "all")
    const decodeSpy = spyOn(JSON, "parse")
    try {
      const matches = searchEvents({
        stateDir: projectStateDir(baseDir), sessionId: "session", actor: "actor", typePatterns: ["TARGET.NOTE"],
        sinceTimestamp: 50, untilTimestamp: 150, order: "desc", limit: 2,
      }).matches
      expect(matches.map(rowTimestamp)).toEqual([150, 149])
      const sql = querySpy.mock.calls.map(([text]) => text).find((text) => text.includes("$afterPosition"))
      expect(sql?.replace(/\s+/g, " ").trim()).toStartWith("select position, timestamp from event ")
      expect(sql).not.toContain("payload")
      expect(sql).not.toContain("*")
      expect(querySpy.mock.calls.map(([text]) => text)).toContain("select * from event where position = ?")
      expect(sql).toContain("session_id = $sessionId")
      expect(sql).toContain("actor = $actor")
      expect(sql).toContain("timestamp >= $sinceTimestamp")
      expect(sql).toContain("timestamp <= $untilTimestamp")
      expect(sql).toContain("type in ($patternType0)")
      // No timestamp index exists: a timestamp sort in SQL would sort every match.
      expect(sql).toContain("order by position desc")
      expect(sql).not.toContain("order by timestamp")
      expect(sql).not.toContain("TARGET.NOTE")
      expect(allSpy).not.toHaveBeenCalled()
      expect(decodeSpy.mock.calls.filter(([text]) => text.includes("acquired-"))).toHaveLength(2)
    } finally {
      querySpy.mockRestore()
      allSpy.mockRestore()
      decodeSpy.mockRestore()
    }
  })

  it("iterates payload predicates until enough matches, without applying an early SQL limit", () => {
    const { baseDir, dbPath, store } = workspace()
    for (let i = 1; i <= 6; i++) append(store, i, {
      type: i === 6 ? "tool.input.completed" : "target.note",
      payload: { marker: `acquired-${i}`, requestId: i === 5 ? "wanted" : "other" },
    })
    store.close()
    const db = new Database(dbPath)
    db.run("update event set payload = 'malformed' where position = 6")
    // A store from before the request-id index filters request ids on decoded payloads.
    db.run("drop index event_request_idx")
    db.close()
    const querySpy = spyOn(Database.prototype, "query")
    const decodeSpy = spyOn(JSON, "parse")
    try {
      expect(searchEvents({ stateDir: projectStateDir(baseDir), requestId: "wanted", pattern: "acquired", limit: 1 }).matches.map(rowTimestamp))
        .toEqual([5])
      const sql = querySpy.mock.calls.map(([text]) => text).find((text) => text.includes("$afterPosition"))
      expect(sql).not.toContain("limit")
      expect(decodeSpy.mock.calls.filter(([text]) => text.includes("acquired-"))).toHaveLength(5)
      expect(searchEvents({ stateDir: projectStateDir(baseDir), typePatterns: ["target.note"], limit: 0 }).matches.map(rowTimestamp))
        .toEqual([1, 2, 3, 4, 5])
      expect(() => searchEvents({ stateDir: projectStateDir(baseDir), typePatterns: ["tool.input.completed"], limit: 1 })).toThrow("corrupt event row")
      expect(() => searchEvents({ stateDir: projectStateDir(baseDir), limit: 0 })).toThrow("corrupt event row")
      expect(() => searchEvents({ stateDir: projectStateDir(baseDir), requestId: "absent", limit: 1 })).toThrow("corrupt event row")
      expect(() => searchEvents({ stateDir: projectStateDir(baseDir), errorsOnly: true, limit: 1 })).toThrow("corrupt event row")
    } finally {
      querySpy.mockRestore()
      decodeSpy.mockRestore()
    }
  })

  it("seeks a request id through the request-id index, with the same rows as the decoded-payload filter", () => {
    const { baseDir, dbPath, store } = workspace()
    for (let i = 1; i <= 12; i++) {
      append(store, i, { sessionId: i % 2 ? "session" : "other-session", payload: { marker: `acquired-${i}`, ...(i % 4 ? {} : { requestId: "other" }), ...(i % 3 ? {} : { requestId: "wanted" }) } })
    }
    store.close()
    const queries = [
      { stateDir: projectStateDir(baseDir), requestId: "wanted", limit: 0 },
      { stateDir: projectStateDir(baseDir), requestId: "wanted", sessionId: "session", limit: 0 },
      { stateDir: projectStateDir(baseDir), requestId: "wanted", typePatterns: ["target"], order: "desc" as const, limit: 2 },
    ]
    const search = () => queries.map((query) => searchEvents(query).matches.map(rowTimestamp))
    const querySpy = spyOn(Database.prototype, "query")
    const decodeSpy = spyOn(JSON, "parse")
    let indexed: number[][]
    try {
      indexed = search()
      expect(indexed).toEqual([[3, 6, 9, 12], [3, 9], [12, 9]])
      expect(decodeSpy.mock.calls.filter(([text]) => text.includes("acquired-"))).toHaveLength(8)
      const statements = querySpy.mock.calls.flatMap(([sql]) => sql.includes("$requestId") ? [sql] : [])
      expect(statements).toHaveLength(queries.length)
      const db = new Database(dbPath, { readonly: true })
      try {
        for (const sql of statements) {
          expect(sql).toContain(`${REQUEST_ID_EXPRESSION} = $requestId`)
          const plan = db.query<{ detail: string }, []>(`explain query plan ${sql}`).all()
          expect(plan.map(({ detail }) => detail).join("\n")).toContain("event_request_idx")
        }
      } finally {
        db.close()
      }
    } finally {
      querySpy.mockRestore()
      decodeSpy.mockRestore()
    }
    const db = new Database(dbPath)
    db.run("drop index event_request_idx")
    db.close()
    expect(search()).toEqual(indexed)
    buildRequestIndex(dbPath)
    const corrupt = new Database(dbPath)
    corrupt.run("update event set payload = 'malformed' where position = 1")
    corrupt.close()
    expect(search()).toEqual(indexed)
  })

  it("preserves literal, glob, Unicode, and empty-pattern semantics through bound exact types", () => {
    const { dbPath, store } = workspace()
    const types = ["pre.TARGET.NOTE.post", "targetXnote", "a%_[b].note", "ÉVÉNEMENT.Note", "other.note"]
    for (const type of types) append(store, 1, { type })
    store.close()
    const connection = openEventSearch(dbPath)!
    try {
      const cases: [string[], string[]][] = [
        [["target.note"], [types[0]!]],
        [["*TARGET.NOTE*"], [types[0]!]],
        [["a%_[b].*"], [types[2]!]],
        [["événement"], [types[3]!]],
        [["*ÉVÉNEMENT.*", "other"], types.slice(3)],
        [["' OR 1=1 --"], []],
        [[""], types],
        [[], types],
      ]
      for (const [typePatterns, expected] of cases) {
        expect([...connection.scan({ typePatterns })].map((row) => row.type)).toEqual(expected)
      }
      expect([...connection.scan({ types: ["target.note"] })]).toEqual([])
      expect([...connection.scan({ types: [types[0]!] })].map((row) => row.type)).toEqual([types[0]!])
    } finally {
      connection.close()
    }
  })

  it("keeps position ranges inclusive and metadata envelopes independent of payload decoding", () => {
    const { dbPath, store } = workspace()
    append(store, 30)
    append(store, 10)
    append(store, 20)
    store.close()
    const db = new Database(dbPath)
    db.run("update event set payload = '[]' where position = 2")
    db.close()
    const connection = openEventSearch(dbPath)!
    try {
      expect(connection.timestampRange({ positionRange: { start: 1, end: 3 } }))
        .toEqual({ sinceTimestamp: 10, untilTimestamp: 30 })
      expect(connection.timestampRange({ positionRange: { start: 90, end: 99 } })).toBeNull()
      expect([...connection.scan({ afterPosition: 2 })].map((row) => row.position)).toEqual([3])
      expect([...connection.scan({ afterPosition: 99, positionRange: { start: 3, end: 3 } })].map((row) => row.position)).toEqual([3])
      expect([...connection.scan({ sinceTimestamp: 20, untilTimestamp: 30, order: "desc" })].map((row) => row.position)).toEqual([3, 1])
      expect(() => [...connection.scan({ positionRange: { start: 2, end: 2 } })]).toThrow("corrupt event row")
    } finally {
      connection.close()
    }
  })

  it("bounds every timestamp-window pass by position across gaps and small timestamp inversions", () => {
    const { dbPath, store } = workspace()
    const sinceTimestamp = 90 * 120_000
    const untilTimestamp = 110 * 120_000
    const emptyConnection = openEventSearch(dbPath)!
    try {
      expect([...emptyConnection.scan({ sinceTimestamp, untilTimestamp })]).toEqual([])
    } finally {
      emptyConnection.close()
    }
    for (let i = 0; i < 200; i++) {
      const timestamp = i === 89 ? sinceTimestamp + 5 : i === 111 ? untilTimestamp - 5 : i * 120_000
      append(store, timestamp)
    }
    store.close()
    const db = new Database(dbPath)
    db.run("update event set position = position * 1000")
    const querySpy = spyOn(Database.prototype, "query")
    const connection = openEventSearch(dbPath)!
    try {
      const filter = { sinceTimestamp, untilTimestamp }
      const positions = [...connection.scan(filter)].map((fact) => fact.position)
      expect(positions).toEqual(Array.from({ length: 23 }, (_, i) => (90 + i) * 1000))
      expect(connection.timestampRange(filter)).toEqual({ sinceTimestamp, untilTimestamp })
      expect(connection.typeSummaries(filter)).toEqual([{
        type: "target.note", count: 23,
        firstPosition: 90_000, lastPosition: 112_000,
        firstTimestamp: sinceTimestamp, lastTimestamp: untilTimestamp,
      }])
      const windowStatements = querySpy.mock.results.flatMap((result, i) =>
        querySpy.mock.calls[i]![0].includes("$sinceTimestamp") && result.type === "return" ? [result.value] : [])
      // scan, timestampRange, the type counts, and the type's first and last timestamp reads
      expect(windowStatements).toHaveLength(5)
      for (const statement of windowStatements) {
        const plan = db.query<{ detail: string }, []>(`explain query plan ${statement.toString()}`).all()
        expect(plan.some(({ detail }) => /(rowid|position)>\? AND \1<\?/.test(detail))).toBe(true)
      }
      // Without statistics SQLite prefers the type index, which walks every
      // session's rows of that type; a session-scoped read must seek the session.
      querySpy.mockClear()
      const sessionFilter = { sessionId: "session", typePatterns: ["target.note"] }
      expect([...connection.scan(sessionFilter)]).toHaveLength(200)
      expect(connection.timestampRange(sessionFilter)).toEqual({ sinceTimestamp: 0, untilTimestamp: 199 * 120_000 })
      expect(connection.typeSummaries(sessionFilter).map(({ count }) => count)).toEqual([200])
      const sessionStatements = querySpy.mock.results.flatMap((result, i) =>
        querySpy.mock.calls[i]![0].includes("$sessionId") && result.type === "return" ? [result.value] : [])
      expect(sessionStatements).toHaveLength(5)
      for (const statement of sessionStatements) {
        const plan = db.query<{ detail: string }, []>(`explain query plan ${statement.toString()}`).all()
        expect(plan.some(({ detail }) => detail.includes("event_session_idx"))).toBe(true)
      }
      expect([...connection.scan({ sinceTimestamp, afterPosition: 198_000 })].map((fact) => fact.position))
        .toEqual([199_000, 200_000])
      expect([...connection.scan({ untilTimestamp: 120_000 })].map((fact) => fact.position))
        .toEqual([1000, 2000])
      expect([...connection.scan({ ...filter, afterPosition: 199_000, positionRange: { start: 91_000, end: 95_000 } })]
        .map((fact) => fact.position)).toEqual([91_000, 92_000, 93_000, 94_000, 95_000])
      expect([...connection.scan({ sinceTimestamp: 200 * 120_000 })]).toEqual([])
      expect([...connection.scan({ untilTimestamp: -120_000 })]).toEqual([])
    } finally {
      connection.close()
      querySpy.mockRestore()
      db.close()
    }
  })

  it("searches hydrated text beyond the reference preview, and only the preview once the text is unavailable", () => {
    const { baseDir, dbPath, store } = workspace()
    const text = `${"prefix ".repeat(800)}hidden-needle`
    const extracted = extractContent(text)
    if (extracted.kind !== "reference") throw new Error("expected reference fixture")
    expect(extracted.reference.preview).not.toContain("hidden-needle")
    store.append({
      aggregateId: "tool", type: "tool.execution_output.recorded", version: 4,
      timestamp: 1, actor: "flywheel", sessionId: "session",
      payload: { toolUseId: "tool-1", output: extracted.reference },
      contentRows: [extracted.row],
    })
    store.close()
    const matches = searchEvents({ stateDir: projectStateDir(baseDir), pattern: "hidden-needle", limit: 1 }).matches
    expect(matches.map(rowType)).toEqual(["tool.execution_output.recorded"])
    expect(matches[0]?.source === "store" && matches[0].fact.payload.output).toBe(text)
    const db = new Database(dbPath)
    db.run("delete from tool_content")
    db.close()
    expect(searchEvents({ stateDir: projectStateDir(baseDir), pattern: "hidden-needle", limit: 1 }).matches).toEqual([])
    const [marked] = searchEvents({ stateDir: projectStateDir(baseDir), pattern: "prefix", limit: 1 }).matches
    if (marked?.source !== "store") throw new Error("expected the stored output")
    expect(marked.contentUnavailable).toContain("is missing")
    expect(marked.fact.payload.output).toEqual(extracted.reference)
    expect(formatEventSearchMatch(marked)).toContain(`[content unavailable: ${marked.contentUnavailable}]`)
    expect(JSON.parse(formatEventSearchMatch(marked, { json: true })).contentUnavailable).toContain("is missing")
  })

  it("searches the prompt text that a fact shares, and marks the fact once the text is unavailable", () => {
    const { baseDir, dbPath, store } = workspace()
    store.append(promptAssembled("session", "request", section("needle")))
    store.close()
    const search = () => searchEvents({ stateDir: projectStateDir(baseDir), pattern: "needle|systemPromptHash", regex: true, limit: 1 }).matches[0]
    const found = search()
    expect(found?.source === "store" && found.fact.payload.systemPrompt).toBe(section("needle"))
    const db = new Database(dbPath)
    db.run("delete from shared_content")
    db.close()
    const marked = search()
    if (marked?.source !== "store") throw new Error("expected the stored fact")
    expect(marked.contentUnavailable).toContain("is missing")
    expect(marked.fact.payload.systemPrompt).toEqual([{ shared: expect.any(String), bytes: Buffer.byteLength(section("needle")) }])
  })

  it("keeps primary-key payload reads in the identity iterator's initial view", () => {
    const { dbPath, store } = workspace()
    for (const timestamp of [3, 1, 2]) append(store, timestamp)
    const writer = new Database(dbPath)
    const connection = openEventSearch(dbPath)!
    const facts: StoredFact[] = []
    try {
      for (const fact of connection.scan({ sortBy: "timestamp" })) {
        facts.push(fact)
        if (facts.length === 1) writer.run("update event set payload = 'malformed' where timestamp = 2")
      }
      expect(facts.map((fact) => fact.timestamp)).toEqual([1, 2, 3])
      expect(facts[1]?.payload).toEqual({ marker: "acquired-2" })
      expect(() => [...connection.scan({ sortBy: "timestamp" })]).toThrow("corrupt event row")
    } finally {
      connection.close()
      writer.close()
      store.close()
    }
  })

  it.each(DAMAGED_CONTENT)("resolves only selected or matcher-needed references and marks a corrupt row that holds %s without ending the search", (_name, damaged) => {
    const { baseDir, dbPath, store } = workspace()
    const extracted = extractContent("large tool text ".repeat(500))
    if (extracted.kind !== "reference") throw new Error("expected reference fixture")
    store.append({
      aggregateId: "tool", type: "tool.execution_output.recorded", version: 4,
      timestamp: 1, actor: "flywheel", sessionId: "session",
      payload: { toolUseId: "tool-1", output: extracted.reference },
      contentRows: [extracted.row],
    })
    append(store, 2, { payload: { requestId: "wanted", outcome: "error" } })
    store.close()
    const db = new Database(dbPath)
    db.query("update tool_content set content = ?").run(damaged)
    db.close()
    const querySpy = spyOn(Database.prototype, "query")
    const logScan = spyOn(debugLog, "scanDebugLogFiles").mockImplementation(function* () {
      yield { ts: 0, type: "log.info" }
    })
    try {
      expect(searchEvents({ stateDir: projectStateDir(baseDir), requestId: "wanted", limit: 1 }).matches.map(rowTimestamp)).toEqual([2])
      expect(searchEvents({ stateDir: projectStateDir(baseDir), errorsOnly: true, limit: 1 }).matches.map(rowTimestamp)).toEqual([2])
      expect(searchEvents({ stateDir: projectStateDir(baseDir), limit: 1 }).matches.map(rowType)).toEqual(["log.info"])
      expect(querySpy.mock.calls.some(([sql]) => sql.includes("from tool_content"))).toBe(false)
      const message = "resolved to sha256"
      const [marked] = searchEvents({ stateDir: projectStateDir(baseDir), typePatterns: ["tool.execution_output"], limit: 1 }).matches
      if (marked?.source !== "store") throw new Error("expected the store row")
      expect(marked.contentUnavailable).toContain(message)
      expect(marked.fact.payload.output).toEqual(extracted.reference)
      const line = formatEventSearchMatch(marked)
      expect(line).toContain(`preview=${extracted.reference.preview.slice(0, 40)}`)
      expect(line).toContain(`[content unavailable: ${marked.contentUnavailable}]`)
      expect(JSON.parse(formatEventSearchMatch(marked, { json: true })).contentUnavailable).toContain(message)
      expect(searchEvents({ stateDir: projectStateDir(baseDir), pattern: "not present", limit: 1 }).matches).toEqual([])
      expect(searchEvents({ stateDir: projectStateDir(baseDir), limit: 0 }).matches.map(rowType)).toEqual(["log.info", "tool.execution_output.recorded", "target.note"])
    } finally {
      querySpy.mockRestore()
      logScan.mockRestore()
    }
  })

  it.each(["plain text", "a frame"])("returns raw references from scan and hydrates selected output that is stored as %s before closing", (form) => {
    const { baseDir, dbPath, store } = workspace()
    const text = "exact content ".repeat(500)
    const extracted = extractContent(text)
    if (extracted.kind !== "reference") throw new Error("expected reference fixture")
    store.append({
      aggregateId: "tool", type: "tool.result.recorded", version: 4,
      timestamp: 1, actor: "flywheel", sessionId: "session",
      payload: { toolUseId: "tool-1", parentToolUseId: "parent", outcome: "error", content: extracted.reference },
      contentRows: [extracted.row],
    })
    store.close()
    if (form === "a frame") {
      using db = new Database(dbPath)
      storeFrames(db)
    }
    const connection = openEventSearch(dbPath)!
    try {
      const facts = [...connection.scan({})]
      expect(facts[0]?.version).toBe(4)
      expect(facts[0]?.payload.content).toEqual(extracted.reference)
    } finally {
      connection.close()
    }
    const querySpy = spyOn(Database.prototype, "query")
    try {
      for (const query of [{ errorsOnly: true }, { pattern: "exact content" }]) {
        querySpy.mockClear()
        const matches = searchEvents({ stateDir: projectStateDir(baseDir), ...query, limit: 1 }).matches
        expect(matches[0]?.source === "store" && matches[0].fact.payload.content).toBe(text)
        expect(matches[0]?.source === "store" && matches[0].fact.version).toBe(3)
        expect(querySpy.mock.calls.filter(([sql]) => sql.includes("from tool_content"))).toHaveLength(1)
      }
    } finally {
      querySpy.mockRestore()
    }
  })

  it("returns exact timestamp order and type extents across position inversions inside the margin, reading only to the margin", () => {
    const { baseDir, dbPath, store } = workspace()
    const base = 10_000_000
    // Pairs share a timestamp, and every fifth row trails position order by up
    // to nine minutes, inside the ten-minute margin. Each type's first row is
    // not its earliest, and the last two rows trail the newest timestamps.
    for (let i = 0; i < 400; i++) {
      const lag = i % 5 === 2 ? 540_000 - (i % 7) * 10_000 : 0
      append(store, base + Math.floor(i / 2) * 60_000 - lag, {
        type: i % 4 === 0 ? "turn.failed" : "target.note",
        sessionId: i % 2 ? "a" : "b",
        actor: i % 3 ? "actor" : "other",
        payload: { marker: `acquired-${i}`, ...(i % 11 === 0 ? { outcome: "error" } : {}) },
      })
    }
    append(store, base + 199 * 60_000 - 500_000)
    append(store, base + 199 * 60_000 - 450_000, { type: "turn.failed" })
    store.close()
    const db = new Database(dbPath, { readonly: true })
    const oldOrder = (where: string, order: "asc" | "desc") => db.query<{ position: number }, []>(
      `select position from event where ${where} order by timestamp ${order}, position ${order}`,
    ).all().map(({ position }) => position)
    const positions = (rows: ReturnType<typeof searchEvents>["matches"]) =>
      rows.map((row) => row.source === "store" ? row.fact.position : -1)
    const sinceTimestamp = base + 40 * 60_000
    const untilTimestamp = base + 120 * 60_000
    const connection = openEventSearch(dbPath)!
    try {
      const cases: [Parameters<typeof searchEvents>[0], string][] = [
        [{ stateDir: projectStateDir(baseDir) }, "1"],
        [{ stateDir: projectStateDir(baseDir), errorsOnly: true }, "type = 'turn.failed' or json_extract(payload, '$.outcome') = 'error'"],
        [{ stateDir: projectStateDir(baseDir), sessionId: "a", typePatterns: ["target"] }, "session_id = 'a' and type = 'target.note'"],
        [{ stateDir: projectStateDir(baseDir), sinceTimestamp, untilTimestamp }, `timestamp between ${sinceTimestamp} and ${untilTimestamp}`],
      ]
      for (const order of ["asc", "desc"] as const) {
        for (const [query, where] of cases) {
          const all = oldOrder(where, order)
          for (const limit of [1, 120, 0]) {
            expect(positions(searchEvents({ ...query, order, limit }).matches)).toEqual(limit ? all.slice(0, limit) : all)
          }
        }
      }

      const oldSummaries = (where: string) => db.query<EventTypeSummary, []>(`
        select type, count(*) as count, min(position) as firstPosition, max(position) as lastPosition,
          min(timestamp) as firstTimestamp, max(timestamp) as lastTimestamp
        from event where ${where} group by type order by type asc
      `).all()
      const summaryCases: [Parameters<typeof connection.typeSummaries>[0], string][] = [
        [{}, "1"],
        [{ sessionId: "a" }, "session_id = 'a'"],
        [{ actor: "other" }, "actor = 'other'"],
        [{ typePatterns: ["turn"] }, "type = 'turn.failed'"],
        [{ sinceTimestamp, untilTimestamp }, `timestamp between ${sinceTimestamp} and ${untilTimestamp}`],
        [{ afterPosition: 150 }, "position > 150"],
        [{ positionRange: { start: 3, end: 30 } }, "position between 3 and 30"],
      ]
      for (const [filter, where] of summaryCases) expect(connection.typeSummaries(filter)).toEqual(oldSummaries(where))
      expect(oldSummaries("1")).toContainEqual(expect.objectContaining({ type: "turn.failed", firstPosition: 1, firstTimestamp: base - 130_000 }))
    } finally {
      connection.close()
      db.close()
    }

    let identitiesRead = 0
    const iterate = Statement.prototype.iterate
    const iterateSpy = spyOn(Statement.prototype, "iterate").mockImplementation(function* (this: Statement, ...args: never[]) {
      for (const row of iterate.apply(this, args)) {
        identitiesRead += 1
        yield row
      }
    })
    const decodeSpy = spyOn(JSON, "parse")
    try {
      for (const order of ["asc", "desc"] as const) {
        identitiesRead = 0
        decodeSpy.mockClear()
        expect(searchEvents({ stateDir: projectStateDir(baseDir), order, limit: 5 }).matches).toHaveLength(5)
        // Two rows a minute: the fifth match plus the ten-minute margin is
        // about 25 rows of the 402, wherever the read starts.
        expect(identitiesRead).toBeLessThan(40)
        expect(decodeSpy.mock.calls.filter(([text]) => text.includes("acquired-"))).toHaveLength(5)
      }
    } finally {
      iterateSpy.mockRestore()
      decodeSpy.mockRestore()
    }
  })

})
