import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { InvariantViolation } from "../../../../../src/infra/guards/invariant"
import { createStoreReadCounter } from "../../../../../src/infra/diagnostics/store-read-counter"
import { CorruptEventRowError, type EventStoreAppend, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventReadSurface } from "../../../../../src/infra/substrate/store/sqlite-event-read-surface"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createSqliteEventInserter } from "../../../../../src/infra/substrate/store/sqlite-event-store-core"
import { openEventSearch } from "../../../../../src/infra/substrate/store/search/event-store-search"
import { temporaryDirectories } from "../../../../helpers/directories"
import { promptAssembled, promptFixed, section, SEPARATOR, sharedTextOf, toolSurface, toolsOf } from "../../../../helpers/shared-prompt-facts"
import { countStatementWork } from "../../../../helpers/statement-work"

const temporaryDirectory = temporaryDirectories()
let file: string
let store: LocalSqliteEventStore
let db: Database

beforeEach(() => {
  file = join(temporaryDirectory("shared-text-"), "events.sqlite")
  store = createSqliteEventStore(file)
  db = new Database(file)
})
afterEach(() => {
  db.close()
  store.close()
})

const rows = () => db.query<{ version: number; payload: string }, []>("select version, payload from event order by position").all()

describe("text that sessions share", () => {
  test.each<[string, EventStoreAppend, number, (stored: string) => object, string[]]>([
    // The loader joins the instruction files inside one part, so one part holds several sections.
    ["a request's prompt", promptAssembled("s", "r", [section("core"), "short", section("agents")].join(SEPARATOR)), 6,
      (stored) => JSON.parse(stored).systemPrompt, [section("core"), section("agents")]],
    ["a fixed prompt", promptFixed("s", [section("core"), "short", [section("agents"), section("import")].join(SEPARATOR)]), 2,
      (stored) => JSON.parse(stored).parts.map((part: { text: unknown }) => part.text), [section("core"), section("agents"), section("import")]],
    ["a tool surface", toolSurface("s", "r"), 6,
      (stored) => JSON.parse(stored).surface, [JSON.stringify({ omittedTools: [{ name: "web", reason: "disabled" }], tools: toolsOf("read") })]],
  ])("the row of %s names each larger text once, and every reader receives the appended bytes", (_name, fact, storedVersion, site, texts) => {
    const written = JSON.stringify(fact.payload)
    const answered = [store.append(fact), ...store.appendBatch([{ ...fact, sessionId: "other", aggregateId: "session:other" }])]

    expect(rows().map(({ version }) => version)).toEqual([storedVersion, storedVersion])
    expect(sharedTextOf(db)).toEqual({ texts, names: ["other", "s"].flatMap((id) => texts.map((text) => [id, text])), unnamed: 0 })
    for (const { payload } of rows()) {
      for (const text of texts) expect(payload).not.toContain(JSON.stringify(text).slice(1, -1))
      expect(JSON.stringify(site(payload)).match(/"shared":"[a-f0-9]{64}"/g)).toHaveLength(texts.length)
    }
    const { aggregateId, type, version } = fact
    const read = { "read": store.read()[0], "tolerant": store.readTolerant()[0], "latest": store.readLatestByAggregateAndTypes(aggregateId, [type])[0], "append": answered[0] }
    for (const [reader, received] of Object.entries(read)) {
      if (received === undefined || received instanceof CorruptEventRowError) throw new Error(`${reader} received no fact`)
      expect({ reader, version: received.version, payload: JSON.stringify(received.payload) }).toEqual({ reader, version, payload: written })
    }
    expect(store.readLatestPayloadByAggregateAndType(aggregateId, type)).toBe(written)
    const search = openEventSearch(file)!
    try {
      expect([...search.scan({})].map((found) => JSON.stringify(search.hydrate(found).payload))).toEqual([written, written])
    } finally {
      search.close()
    }
  })

  test.each<[string, EventStoreAppend]>([
    ["no text larger than its reference", promptFixed("s", ["short", "x".repeat(88)])],
    ["the hash of an earlier prompt alone", promptAssembled("s", "r", undefined, section("core"))],
    ["text that SQLite cannot keep", promptFixed("s", [`${section("core")}\ud800`])],
  ])("a fact with %s is stored as it is", (_name, fact) => {
    store.append(fact)
    expect(rows()).toEqual([{ version: fact.version, payload: JSON.stringify(fact.payload) }])
    expect(sharedTextOf(db).texts).toEqual([])
  })

  test("a refused append leaves neither a text nor a name, and its peer in the same commit keeps both", () => {
    db.exec("create trigger refuse before insert on event when new.type = 'test.refused' begin select raise(abort, 'refused'); end")
    const named = promptFixed("refused", [section("refused"), section("core")])
    const settled = store.commitItems([
      { sessionId: "s", events: [promptFixed("s", [section("core")])] },
      // The first fact of this item has stored its texts when the second one is refused.
      { sessionId: "refused", events: [named, { ...named, type: "test.refused" }] },
    ])
    expect(settled.map(({ kind }) => kind)).toEqual(["stored", "rejected"])
    expect(sharedTextOf(db)).toEqual({ texts: [section("core")], names: [["s", section("core")]], unnamed: 0 })
  })

  test("a text that is gone or changed is damage of its row, which a strict read throws and a tolerant one answers in place", () => {
    store.appendBatch([promptFixed("s", [section("gone")]), promptFixed("s", [section("changed")]), promptFixed("s", [section("whole")])])
    db.query("delete from shared_content where content = ?").run(section("gone"))
    db.query("update shared_content set content = 'other' where content = ?").run(section("changed"))

    expect(() => store.read()).toThrow("is missing")
    const [gone, changed, whole] = store.readTolerant()
    expect(gone).toBeInstanceOf(CorruptEventRowError)
    expect(changed).toMatchObject({ message: expect.stringContaining("resolved to"), sessionId: "s", position: 2 })
    expect(whole).toMatchObject({ version: 1, position: 3 })
    // A search catches this error, and shows the row with its references.
    const search = openEventSearch(file)!
    try {
      expect(() => search.hydrate([...search.scan({ limit: 1 })][0]!)).toThrow(InvariantViolation)
    } finally {
      search.close()
    }
  })

  test("the read counter counts the row as it is stored, and no text", () => {
    store.append(promptFixed("s", [section("core")]))
    const counter = createStoreReadCounter()
    createSqliteEventReadSurface(db, counter).read({ sessionId: "s" })
    const scope = counter.take()?.sessions.get("s")
    expect(scope?.families.get("conversation.prompt.fixed")?.reduce((total, { bytes }) => total + bytes, 0)).toBe(rows()[0]!.payload.length)
    expect(scope?.content).toEqual({ text: { rows: 0, bytes: 0 }, node: { rows: 0, bytes: 0 } })
  })
})

test("an append does as much statement work as its own texts need, for any number of texts, names, sessions, and facts", () => {
  /** The statement work of one append that names `texts` texts beside `others` sessions with facts of their own. */
  function workBeside(others: number, texts: number): number {
    using memory = new Database(":memory:")
    const work = countStatementWork(memory)
    const inserter = createSqliteEventInserter(memory)
    const known = section("known by every session")
    for (let index = 0; index < others; index += 1) inserter.insertEventRows([{ ...promptFixed(`other-${index}`, [known, section(`other ${index}`)]), id: `other-${index}` }])
    const before = work.total
    inserter.insertEventRows([{ ...promptFixed("s", [known, ...Array.from({ length: texts - 1 }, (_, index) => section(`own ${index}`))]), id: "own" }])
    return work.total - before
  }
  const [one, two, five] = [workBeside(0, 1), workBeside(0, 2), workBeside(0, 5)]
  expect(five - two).toBe(3 * (two - one))
  expect([workBeside(300, 1), workBeside(300, 2)]).toEqual([one, two])
})
