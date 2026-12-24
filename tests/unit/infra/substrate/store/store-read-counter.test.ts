import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test"
import { createSqliteEventReadSurface } from "../../../../../src/infra/substrate/store/sqlite-event-read-surface.js"
import { createSqliteEventInserter } from "../../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { createStoreReadCounter, READ_WINDOW_SESSION_LIMIT, type ReadWindow } from "../../../../../src/infra/diagnostics/store-read-counter.js"

const NOW = Date.UTC(2026, 0, 100)
const HOUR = 3_600_000
const DAY = 24 * HOUR

let db: Database

beforeEach(() => {
  setSystemTime(NOW)
  db = new Database(":memory:")
  createSqliteEventInserter(db).insertEventRows([
    { sessionId: "one", aggregateId: "session:one", type: "noted", timestamp: NOW - 100 * DAY },
    { sessionId: "one", aggregateId: "conversation:alpha", type: "said", timestamp: NOW - 3 * DAY },
    { sessionId: "two", aggregateId: "session:two", type: "noted", timestamp: NOW - 2 * HOUR },
    { sessionId: "run", aggregateId: "workflow:run", type: "noted", timestamp: NOW },
    { sessionId: "one", aggregateId: "conversation:alpha", type: "said", timestamp: NOW - 40 * DAY },
  ].map((fact, index) => ({ ...fact, id: `event-${index}`, version: 1, actor: "test", payload: { text: "a" } })))
  const content = db.query("insert into tool_content (session_id, sha256, content, bytes, session_content_node) values (?1, ?2, ?3, 5, ?4)")
  content.run("one", "text", "hello", 0)
  content.run("one", "node", "[\"a\"]", 1)
})

afterEach(() => {
  setSystemTime()
  db.close()
})

/** Rows by age bucket of each family, per scope: a session id, or `*` for the reads that name none. */
function rowsOf(window: ReadWindow | undefined) {
  return Object.fromEntries([...window?.sessions ?? [], ["*", window?.workspace] as const].flatMap(([id, scope]) =>
    [...scope?.families ?? []].map(([family, ages]) => [`${id} ${family}`, ages.map((age) => age.rows)])))
}

test("counts every fact row that a read returns, by family and row age, under the session of a scoped read", () => {
  const counter = createStoreReadCounter()
  const reader = createSqliteEventReadSurface(db, counter)

  expect(reader.read({ sessionId: "one" })).toHaveLength(3)
  expect(reader.readTolerant({ aggregateId: "conversation:alpha" })).toHaveLength(2)
  expect(reader.read({ aggregateIds: ["session:one", "session:two"] })).toHaveLength(2)
  expect(reader.readLatestPayloadByAggregateAndType("session:two", "noted")).not.toBeNull()
  expect(reader.readLatestByAggregateAndTypes("workflow:run", ["noted", "absent"])).toHaveLength(1)
  const window = counter.take()
  expect(rowsOf(window)).toEqual({
    "one noted": [0, 0, 0, 0, 0, 0, 2],
    "one said": [0, 0, 0, 2, 0, 2, 0],
    "two noted": [0, 2, 0, 0, 0, 0, 0],
    "run noted": [1, 0, 0, 0, 0, 0, 0],
  })
  expect([...window?.sessions.get("one")?.aggregateFamilies ?? []]).toEqual(["session", "conversation"])
  expect(window?.sessions.get("two")?.families.get("noted")?.[1]?.bytes).toBe(2 * '{"text":"a"}'.length)

  expect(reader.read({ types: ["noted"] })).toHaveLength(3)
  expect(reader.read({ positions: [2] })).toHaveLength(1)
  expect(reader.read({ aggregatePrefix: "workflow:" })).toHaveLength(1)
  expect(rowsOf(counter.take())).toEqual({ "* noted": [2, 1, 0, 0, 0, 0, 1], "* said": [0, 0, 0, 1, 0, 0, 0] })
})

test("counts every content row that a read returns, without an age", () => {
  const counter = createStoreReadCounter()
  const reader = createSqliteEventReadSurface(db, counter)

  expect(reader.toolContent.resolve("one", "text")).toBe("hello")
  expect(reader.toolContent.resolve("one", "absent")).toBeNull()
  expect(reader.readSessionContentNode?.("one", "node")).toEqual(["a"])
  expect(reader.readSessionContentNode?.("one", "text")).toBeNull()

  const one = counter.take()?.sessions.get("one")
  expect(one?.content).toEqual({ text: { rows: 1, bytes: 5 }, node: { rows: 1, bytes: 5 } })
  expect(one?.families.size).toBe(0)
})

test("a window ends when it is taken, and one without a returned row is nothing", () => {
  const counter = createStoreReadCounter()
  const reader = createSqliteEventReadSurface(db, counter)
  reader.currentPosition()
  reader.countByAggregate("session:one")
  expect(reader.read({ sessionId: "absent" })).toEqual([])
  expect(counter.take()).toBeUndefined()

  setSystemTime(NOW + 2 * HOUR)
  reader.read({ sessionId: "two" })
  expect(counter.take()).toMatchObject({ windowMs: 2 * HOUR })
  expect(counter.take()).toBeUndefined()
})

test("each window that reaches the session limit calls the callback once", () => {
  const counter = createStoreReadCounter()
  const onSessionLimit = mock(() => {})
  counter.onSessionLimit = onSessionLimit
  const readSessions = (from: number, to: number) => {
    for (let index = from; index < to; index += 1) counter.facts([{ session_id: `s-${index}`, aggregate_id: `session:s-${index}`, type: "noted", timestamp: NOW, payload: "{}" }], true)
  }

  readSessions(0, READ_WINDOW_SESSION_LIMIT - 1)
  readSessions(0, READ_WINDOW_SESSION_LIMIT - 1)
  expect(onSessionLimit).toHaveBeenCalledTimes(0)
  counter.content("content-only", "text", "hello")
  expect(onSessionLimit).toHaveBeenCalledTimes(1)
  readSessions(0, READ_WINDOW_SESSION_LIMIT + 5)
  expect(onSessionLimit).toHaveBeenCalledTimes(1)

  counter.take()
  readSessions(0, READ_WINDOW_SESSION_LIMIT - 1)
  expect(onSessionLimit).toHaveBeenCalledTimes(1)
  readSessions(READ_WINDOW_SESSION_LIMIT - 1, READ_WINDOW_SESSION_LIMIT)
  expect(onSessionLimit).toHaveBeenCalledTimes(2)
})
