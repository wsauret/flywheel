import { Database } from "bun:sqlite"
import { expect, jest, spyOn, test } from "bun:test"
import { Schema } from "effect"
import { DebugLog, type DebugLogRecordInput } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { yieldToNextTask } from "../../../../../../src/infra/process/task-scheduling.js"
import { asAsyncEventReadSurface, type EventStoreAppend, type EventStoreReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventReadSurface } from "../../../../../../src/infra/substrate/store/sqlite-event-read-surface.js"
import { createSqliteEventInserter } from "../../../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { createStoreReadCounter, READ_WINDOW_SESSION_LIMIT } from "../../../../../../src/infra/diagnostics/store-read-counter.js"
import { buildSessionMetadataAppend } from "../../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { readSessionKinds } from "../../../../../../src/orchestration/session/metadata/session-kinds.js"
import { catalogSessionKinds } from "../../../../../../src/orchestration/session/metadata/session-metadata-projection.js"
import { installedConversationDeletionFacts } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { workflowDeletion } from "../../../../../../src/orchestration/modules/workflows/run-facts.js"
import { reportStoreReads, StoreReadTotalsSchema, type SessionKinds } from "../../../../../../src/orchestration/session/persistence/storage/store-read-totals.js"
import { FIXTURE_EXECUTION_CWD } from "../../../../../helpers/directories.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"

const HOUR = 3_600_000
const DAY = 24 * HOUR

function created(id: string, parent?: string): EventStoreAppend {
  const common = { label: id, lifecycleState: "inactive" as const, executionCwd: FIXTURE_EXECUTION_CWD, lastUpdated: "2026-01-01T00:00:00.000Z", conversationId: id }
  return buildSessionMetadataAppend(id, buildSessionCreatedFact(parent
    ? { ...common, kind: "subagent", command: "subagent", launchedFrom: { parentSessionId: parent, toolUseId: `tool-${id}` } }
    : { ...common, kind: "chat", command: "chat" }))
}

function noted(sessionId: string, ageMs: number, aggregateId = `session:${sessionId}`): EventStoreAppend {
  return { aggregateId, sessionId, type: "noted", version: 1, timestamp: Date.now() - ageMs, actor: "test", payload: {} }
}

/** A counted store of `facts`, the owner that reports its reads, and the records that the owner wrote. The owner names
 *  sessions from the catalog, or with `namedBy`. */
function countedStore(facts: readonly EventStoreAppend[], namedBy?: (store: EventStoreReadSurface, sessionIds: readonly string[]) => Promise<SessionKinds>) {
  const db = new Database(":memory:")
  createSqliteEventInserter(db).insertEventRows(facts.map((fact, index) => ({ ...fact, id: `event-${index}` })))
  const counter = createStoreReadCounter()
  const store = createSqliteEventReadSurface(db, counter)
  const requests = countStateRequests(asAsyncEventReadSurface(store))
  const records: DebugLogRecordInput[] = []
  const recorded = spyOn(DebugLog, "record").mockImplementation((input) => { if (input.type === "event_store.reads.counted") records.push(input) })
  const owner = reportStoreReads({ counter, sessionKinds: (sessionIds) => namedBy?.(store, sessionIds) ?? catalogSessionKinds(requests.reader), role: "state", projectRoot: "/scratch/project" })
  return {
    db, store, requests, records, owner,
    /** The reads by session kind of each record. */
    kinds: () => records.map(({ payload }) => Schema.decodeUnknownSync(StoreReadTotalsSchema)(payload).kinds),
    async [Symbol.asyncDispose]() {
      await owner.close()
      recorded.mockRestore()
      db.close()
    },
  }
}

/** The reads of one kind that returned only `noted` rows, by age bucket. */
function family(...rows: number[]) {
  const none = { rows: 0, bytes: 0 }
  return { families: { noted: { rows, bytes: rows.map((count) => count * 2) } }, content: { text: none, node: none } }
}

test("close writes one record of the reads by session kind, and no record of a window without reads", async () => {
  await using idle = countedStore([created("chat")])
  await idle.owner.close()
  expect(idle.records).toEqual([])

  await using counted = countedStore([
    created("chat"), created("child", "chat"), created("gone"),
    buildSessionMetadataAppend("gone", { type: "session.deleted", version: 1, actor: "flywheel", payload: { lastUpdated: "2026-01-01T00:00:00.000Z" } }),
    noted("chat", 3 * DAY), noted("child", 0), noted("child", 40 * DAY), noted("gone", 100 * DAY), noted("run", 0, "workflow:run"), noted("lost", 0),
  ])
  for (const sessionId of ["chat", "child", "gone", "run", "lost"]) counted.store.read({ sessionId, types: ["noted"] })
  counted.store.read({ types: ["noted"] })
  await counted.owner.close()

  expect(counted.records).toHaveLength(1)
  expect(counted.records[0]?.payload).toEqual({
    role: "state",
    projectRoot: "/scratch/project",
    windowMs: expect.any(Number),
    kinds: {
      chat: { sessions: [0, 0, 0, 1, 0, 0, 0], ...family(0, 0, 0, 1, 0, 0, 0) },
      subagent: { sessions: [1, 0, 0, 0, 0, 0, 0], ...family(1, 0, 0, 0, 0, 1, 0) },
      deleted: { sessions: [0, 0, 0, 0, 0, 0, 1], ...family(0, 0, 0, 0, 0, 0, 1) },
      workflow: { sessions: [1, 0, 0, 0, 0, 0, 0], ...family(1, 0, 0, 0, 0, 0, 0) },
      unknown: { sessions: [1, 0, 0, 0, 0, 0, 0], ...family(1, 0, 0, 0, 0, 0, 0) },
      workspace: { sessions: [0, 0, 0, 0, 0, 0, 0], ...family(3, 0, 0, 1, 0, 1, 1) },
    },
  })
})

test("an owner without the session catalog names each kind as the catalog does, from the named sessions alone", async () => {
  const damaged: EventStoreAppend = { ...created("damaged"), payload: { kind: "chat" } }
  const deletion = (id: string) => buildSessionMetadataAppend(id, { type: "session.deleted", version: 1, actor: "flywheel", payload: { lastUpdated: "2026-01-01T00:00:00.000Z" } })
  await using counted = countedStore([
    created("chat"), created("child", "chat"), created("gone"), deletion("gone"), created("again"), deletion("again"), created("again"), damaged,
    ...workflowDeletion("run", 0), created("stored-run"), ...workflowDeletion("stored-run", 0),
    ...Array.from({ length: 600 }, (_, index) => created(`chat-${index}`)),
  ])
  const named = ["chat", "child", "gone", "again", "damaged", "missing", "run", "stored-run", ...Array.from({ length: 600 }, (_, index) => `chat-${index}`)]
  const catalog = await catalogSessionKinds(counted.requests.reader)
  const kinds = await readSessionKinds(counted.store, named, installedConversationDeletionFacts())
  expect(named.map((id) => kinds.get(id))).toEqual(named.map((id) => catalog.get(id)))
  expect(named.slice(0, 8).map((id) => kinds.get(id))).toEqual(["chat", "subagent", "deleted", "chat", undefined, undefined, "deleted", "deleted"])

  // One row for the one session, whatever the store holds beside it.
  let rows = 0
  await readSessionKinds({ readTolerant(query) {
    const facts = counted.store.readTolerant(query)
    rows += facts.length
    return facts
  } }, ["chat"], installedConversationDeletionFacts())
  expect(rows).toBe(1)
})

test("the lookup of the session kinds is not counted, and a read during it is", async () => {
  await using counted = countedStore([created("chat"), created("other"), noted("chat", 0)])
  const { reader } = counted.requests
  const { readPage } = reader
  const started = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  reader.readPage = async (...args) => {
    started.resolve()
    await resumed.promise
    return readPage(...args)
  }
  counted.store.read({ sessionId: "chat", types: ["noted"] })
  const closing = counted.owner.close()
  await started.promise
  counted.store.read({ types: ["noted"] })
  resumed.resolve()
  await closing

  expect(counted.kinds()).toEqual([{
    chat: { sessions: [1, 0, 0, 0, 0, 0, 0], ...family(1, 0, 0, 0, 0, 0, 0) },
    workspace: { sessions: [0, 0, 0, 0, 0, 0, 0], ...family(1, 0, 0, 0, 0, 0, 0) },
  }])
})

test("a session that a read adds during the lookup is named too", async () => {
  const started = Promise.withResolvers<void>()
  await using counted = countedStore([created("chat"), created("late"), noted("chat", 0), noted("late", 0)], (store, sessionIds) => {
    started.resolve()
    return readSessionKinds(store, sessionIds, [])
  })
  counted.store.read({ sessionId: "chat", types: ["noted"] })
  const closing = counted.owner.close()
  await started.promise
  counted.store.read({ sessionId: "late", types: ["noted"] })
  await closing
  expect(counted.kinds()).toEqual([{ chat: { sessions: [2, 0, 0, 0, 0, 0, 0], ...family(2, 0, 0, 0, 0, 0, 0) } }])
})

test("a window that names no session looks up no kind", async () => {
  await using counted = countedStore([created("chat"), noted("chat", 0)])
  counted.store.read({ types: ["noted"] })
  await counted.owner.close()
  expect(counted.requests.take()).toEqual([])
  expect(counted.kinds()).toEqual([
    { workspace: { sessions: [0, 0, 0, 0, 0, 0, 0], ...family(1, 0, 0, 0, 0, 0, 0) } },
  ])
})

test("each hour that had reads writes one record, and an hour without reads writes none", async () => {
  jest.useFakeTimers()
  try {
    await using counted = countedStore([created("chat"), noted("chat", 0)])
    const settled = async () => { for (let turn = 0; turn < 50; turn += 1) await Promise.resolve() }
    counted.store.read({ sessionId: "chat", types: ["noted"] })
    jest.advanceTimersByTime(HOUR)
    await settled()
    expect(counted.records).toHaveLength(1)
    jest.advanceTimersByTime(HOUR)
    await settled()
    expect(counted.records).toHaveLength(1)
    counted.store.read({ sessionId: "chat", types: ["noted"] })
    jest.advanceTimersByTime(HOUR)
    await settled()
    expect(counted.records).toHaveLength(2)
    expect(counted.records[1]?.payload).toMatchObject({ windowMs: 2 * HOUR })
  } finally {
    jest.useRealTimers()
  }
})

test("a window that reaches the session limit writes its record early, and the hourly record keeps its time", async () => {
  jest.useFakeTimers()
  try {
    const runs = Array.from({ length: READ_WINDOW_SESSION_LIMIT - 1 }, (_, index) => `run-${index}`)
    await using counted = countedStore([created("chat"), noted("chat", 0), ...runs.map((id) => noted(id, 0, `workflow:${id}`))])
    const settled = async () => { for (let turn = 0; turn < 50; turn += 1) await Promise.resolve() }
    jest.advanceTimersByTime(HOUR / 2)
    for (const sessionId of ["chat", ...runs]) counted.store.read({ sessionId, types: ["noted"] })
    expect(counted.requests.take()).toEqual([])
    await settled()
    expect(counted.kinds()).toEqual([
      {
        chat: { sessions: [1, 0, 0, 0, 0, 0, 0], ...family(1, 0, 0, 0, 0, 0, 0) },
        workflow: { sessions: [runs.length, 0, 0, 0, 0, 0, 0], ...family(runs.length, 0, 0, 0, 0, 0, 0) },
      },
    ])

    counted.store.read({ sessionId: "chat", types: ["noted"] })
    jest.advanceTimersByTime(HOUR / 2)
    await settled()
    expect(counted.records).toHaveLength(2)
    expect(counted.records[1]?.payload).toMatchObject({ windowMs: HOUR / 2 })
  } finally {
    jest.useRealTimers()
  }
})

test("a window holds at most the session limit and the sessions read during its lookup", async () => {
  const readDuringLookup = 10
  const ids = Array.from({ length: 3 * READ_WINDOW_SESSION_LIMIT }, (_, index) => `chat-${index}`)
  await using counted = countedStore(ids.flatMap((id) => [created(id), noted(id, 0)]))
  const { reader } = counted.requests
  const { readPage } = reader
  let lookup = { started: Promise.withResolvers<void>(), resumed: Promise.withResolvers<void>() }
  reader.readPage = async (...args) => {
    lookup.started.resolve()
    await lookup.resumed.promise
    return readPage(...args)
  }
  let next = 0
  const readSessions = (count: number) => {
    for (const sessionId of ids.slice(next, next += count)) counted.store.read({ sessionId, types: ["noted"] })
  }

  for (const window of [1, 2]) {
    lookup = { started: Promise.withResolvers<void>(), resumed: Promise.withResolvers<void>() }
    readSessions(READ_WINDOW_SESSION_LIMIT)
    await lookup.started.promise
    readSessions(readDuringLookup)
    expect(counted.records).toHaveLength(window - 1)
    lookup.resumed.resolve()
    while (counted.records.length < window) await yieldToNextTask()
  }
  readSessions(ids.length - next)
  await counted.owner.close()

  expect(counted.kinds().map(({ chat }) => chat?.sessions[0])).toEqual([
    READ_WINDOW_SESSION_LIMIT + readDuringLookup,
    READ_WINDOW_SESSION_LIMIT + readDuringLookup,
    READ_WINDOW_SESSION_LIMIT - 2 * readDuringLookup,
  ])
})

test("a failed kind lookup never fails the close", async () => {
  await using counted = countedStore([created("chat")])
  counted.store.read({ sessionId: "chat" })
  counted.requests.reader.capturePosition = async () => { throw new Error("database is locked") }
  counted.requests.reader.readPage = async () => { throw new Error("database is locked") }
  await expect(counted.owner.close()).resolves.toBeUndefined()
  expect(counted.records).toEqual([])
})

test("counting adds no statement to a read, and neither the flush nor its record grows with the reads or the sessions", async () => {
  async function flushAfter(readsPerSession: number, sessions: number) {
    const ids = Array.from({ length: sessions }, (_, index) => `chat-${index}`)
    await using counted = countedStore(ids.flatMap((id) => [created(id), noted(id, 0)]))
    using queries = spyOn(counted.db, "query")
    for (const sessionId of ids) for (let read = 0; read < readsPerSession; read += 1) counted.store.read({ sessionId })
    expect(queries).toHaveBeenCalledTimes(readsPerSession * sessions)
    counted.requests.take()
    await counted.owner.close()
    const record = JSON.stringify(counted.records[0]?.payload)
    return { kinds: counted.kinds().map(Object.keys), requests: counted.requests.take().map((request) => request.method), size: record.replaceAll(/\d+/g, "0").length }
  }
  const small = await flushAfter(2, 3)
  expect(small.kinds).toEqual([["chat"]])
  expect(await flushAfter(200, 3)).toEqual(small)
  expect(await flushAfter(2, 60)).toEqual(small)
})
