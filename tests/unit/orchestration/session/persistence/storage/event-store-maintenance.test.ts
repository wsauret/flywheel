import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store"
import type { LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types"
import type { ToolContentRow } from "../../../../../../src/infra/substrate/runtime-facts/tool-content"
import { resolveEventStoreDbFile } from "../../../../../../src/infra/platform/files/paths"
import { buildSessionContent, type SessionContentNodeRow } from "../../../../../../src/infra/substrate/session-content"
import {
  INCREMENTAL_VACUUM_STEP_PAGES,
  RETIRED_FACT_TYPES,
  deleteSupersededStep,
  incrementalVacuumStep,
  pruneSupersededFactsThrough,
  readStoreUsage,
  type SupersededPruneStep,
  pruneRetiredFactFamilies,
  pruneSupersededFacts,
  readEventStoreMaintenanceStats,
  readEventStoreSizeStats,
  shouldVacuum,
} from "../../../../../../src/orchestration/session/persistence/storage/event-store-maintenance"
import { vacuumEventStore } from "../../../../../../src/orchestration/session/persistence/storage/event-store-rebuild"
import { openExistingContainedDirectory } from "../../../../../../src/infra/platform/files/descriptor-directory"

interface EventPayload {
  [key: string]: unknown
}
let tmpDir: string
let store: LocalSqliteEventStore
let dbPath: string

const DURABLE_TYPES = ["chat.entries.appended", "tool.result.recorded", "workflow.control.committed", "model.usage.measured"] as const

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "flywheel-event-maintenance-"))
  dbPath = resolveEventStoreDbFile(tmpDir)
  store = createSqliteEventStore(dbPath)
})

afterEach(() => {
  store.close()
  rmSync(tmpDir, { recursive: true, force: true })
})


describe("retired-family prune", () => {
  test("a prune deletes every retired family and keeps durable rows, and a second one finds nothing", () => {
    for (const type of RETIRED_FACT_TYPES) {
      append("prune-a", type, 1, "flywheel", 1_000, { marker: type })
      append("prune-b", type, 1, "flywheel", 2_000, { marker: type })
    }
    for (const type of DURABLE_TYPES) {
      append("prune-a", type, 1, "flywheel", 3_000, durablePayload(type))
    }

    const stats = readEventStoreMaintenanceStats(dbPath)
    expect(stats.retiredRowCount).toBe(RETIRED_FACT_TYPES.length * 2)
    expect(stats.retiredPayloadBytes).toBeGreaterThan(0)

    const result = pruneRetiredFactFamilies(dbPath)

    expect(result.storeFound).toBe(true)
    expect(result.rowsDeleted).toBe(RETIRED_FACT_TYPES.length * 2)
    expect(result.deletedByType.map((family) => family.type).sort()).toEqual([...RETIRED_FACT_TYPES].sort())
    for (const family of result.deletedByType) expect(family.count).toBe(2)

    const remainingA = store.read({ aggregateId: "session:prune-a" }).map((event) => event.type).sort()
    expect(remainingA).toEqual([...DURABLE_TYPES].sort())
    expect(store.read({ aggregateId: "session:prune-b" })).toEqual([])
    expect(readEventStoreMaintenanceStats(dbPath).retiredRowCount).toBe(0)

    const second = pruneRetiredFactFamilies(dbPath)
    expect(second).toMatchObject({ storeFound: true, rowsDeleted: 0, payloadBytesDeleted: 0, deletedByType: [] })
    expect(store.read({ aggregateId: "session:prune-a" }).map((event) => event.type).sort()).toEqual(remainingA)
  })

  test("shouldVacuum follows the standing thresholds", () => {
    const MiB = 1024 * 1024
    // Below the 64 MiB floor: never, regardless of ratio.
    expect(shouldVacuum({ dbFileSize: 64 * MiB, reclaimableBytes: 63 * MiB })).toBe(false)
    // Above the floor but under the 20% ratio: no.
    expect(shouldVacuum({ dbFileSize: 1024 * MiB, reclaimableBytes: 100 * MiB })).toBe(false)
    // Above the floor and at the ratio: yes.
    expect(shouldVacuum({ dbFileSize: 400 * MiB, reclaimableBytes: 80 * MiB })).toBe(true)
    // Above the 512 MiB absolute gate: always, even at a tiny ratio.
    expect(shouldVacuum({ dbFileSize: 100_000 * MiB, reclaimableBytes: 513 * MiB })).toBe(true)
  })
})

// The store's insert seam indexes committed chat entries for recall and throws
// on a malformed shape, so the durable seed must carry the real contract.
function durablePayload(type: (typeof DURABLE_TYPES)[number]): EventPayload {
  if (type === "chat.entries.appended") return { conversationId: "conv-1", entries: [] }
  return { marker: type }
}

function append(sessionId: string, type: string, version: number, actor: string, timestamp: number, payload: EventPayload): void {
  store.append({
    aggregateId: `session:${sessionId}`,
    type,
    version,
    timestamp,
    actor,
    sessionId,
    payload,
  })
}

function appendTo(aggregateId: string, sessionId: string, type: string, version: number, payload: EventPayload): void {
  store.append({
    aggregateId,
    type,
    version,
    timestamp: 1_000,
    actor: "flywheel",
    sessionId,
    payload,
  })
}

describe("superseded-fact prune", () => {
  test("keeps the newest row per declared live value and every history row", () => {
    appendOutput("session-a", "call-1", "tail one")
    appendOutput("session-a", "call-2", "other call")
    appendOutput("session-a", "call-1", "settled")
    appendOutput("session-b", "call-1", "another session")
    appendTo("workflow:session-a", "session-a", "queue.state.changed", 1, { status: "running" })
    appendTo("workflow:session-a", "session-a", "queue.state.changed", 1, { status: "paused" })
    append("session-a", "tool.result.recorded", 3, "flywheel", 1_000, { marker: "first" })
    append("session-a", "tool.result.recorded", 3, "flywheel", 1_000, { marker: "second" })
    // Rows without the declared key name no live value, so none supersedes another.
    append("session-a", "conversation.prompt.fixed", 1, "flywheel", 1_000, { marker: "unkeyed one" })
    append("session-a", "conversation.prompt.fixed", 1, "flywheel", 1_000, { marker: "unkeyed two" })

    const result = pruneSupersededFacts(dbPath)

    expect(result.deletedByType.map((family) => [family.type, family.count])).toEqual([
      ["tool.execution_output.recorded", 1],
      ["queue.state.changed", 1],
    ])
    expect(payloads("tool.execution_output.recorded")).toEqual([
      { toolUseId: "call-2", output: "other call" },
      { toolUseId: "call-1", output: "settled" },
      { toolUseId: "call-1", output: "another session" },
    ])
    expect(payloads("queue.state.changed")).toEqual([{ status: "paused" }])
    expect(payloads("tool.result.recorded")).toHaveLength(2)
    expect(payloads("conversation.prompt.fixed")).toHaveLength(2)
    expect(pruneSupersededFacts(dbPath).rowsDeleted).toBe(0)
  })

  test("deletes tool content only when no remaining fact of its session names it", () => {
    const tail = contentRow("running tail")
    const settled = contentRow("settled output")
    const shared = contentRow("shared text")
    appendOutput("session-a", "call-1", reference(tail), [tail])
    appendOutput("session-a", "call-1", reference(shared), [shared])
    appendOutput("session-a", "call-1", reference(settled), [settled])
    append("session-a", "tool.result.recorded", 4, "flywheel", 1_000, { toolUseId: "call-1", content: reference(shared) })
    // The same bytes in another session belong to that session alone.
    appendOutput("session-b", "call-9", reference(tail), [tail])

    const result = pruneSupersededFacts(dbPath)

    expect(result.rowsDeleted).toBe(2)
    expect(result.contentRowsDeleted).toBe(1)
    expect(result.contentBytesDeleted).toBe(tail.bytes)
    expect(storedContent()).toEqual([
      `session-a:${settled.sha256}`,
      `session-a:${shared.sha256}`,
      `session-b:${tail.sha256}`,
    ].sort())
  })

  test("keeps staged session content and indirect children while pruning ordinary unreferenced text", async () => {
    const nodes: SessionContentNodeRow[] = []
    const retained = await buildSessionContent("retained patch".repeat(10_000), async rows => { nodes.push(...rows) })
    const staged = await buildSessionContent("not yet settled", async rows => { nodes.push(...rows) })
    store.stageSessionContentNodes("session-a", nodes)
    append("session-a", "tool.result.recorded", 3, "flywheel", 1_000, { evidence: retained })
    const tail = contentRow("obsolete ordinary output")
    appendOutput("session-a", "call-1", reference(tail), [tail])
    appendOutput("session-a", "call-1", "settled")

    const result = pruneSupersededFacts(dbPath)

    expect(result.contentRowsDeleted).toBe(1)
    expect(result.contentBytesDeleted).toBe(tail.bytes)
    expect(storedContent()).toEqual(nodes.map(row => `session-a:${row.sha256}`).sort())
    expect(store.readSessionContentNode?.("session-a", staged.root)).not.toBeNull()
  })

  test("the step-wise prune beside a live writer keeps the newest row of each live value", async () => {
    appendOutput("session-a", "call-1", "tail one")
    appendOutput("session-a", "call-2", "other call")
    appendOutput("session-a", "call-1", "settled")
    appendTo("workflow:session-a", "session-a", "queue.state.changed", 1, { status: "running" })
    appendTo("workflow:session-a", "session-a", "queue.state.changed", 1, { status: "paused" })
    const steps: SupersededPruneStep[] = []
    const pending: number[] = []
    const bounds: { [eventType: string]: number } = {}
    const prune = () => pruneSupersededFactsThrough(dbPath, async (step) => {
      steps.push(step)
      return deleteSupersededStep(dbPath, step)
    }, { signal: new AbortController().signal, plannedThrough: { ...bounds }, onPlanned: (type, through) => { bounds[type] = through }, onPending: (bytes) => { pending.push(bytes) } })
    const [tailBytes] = payloadBytes("tool.execution_output.recorded")
    const [runningBytes] = payloadBytes("queue.state.changed")

    const result = await prune()

    expect(result.rowsDeleted).toBe(2)
    // The whole plan's bytes first, then what each finished family leaves.
    expect(pending).toEqual([tailBytes! + runningBytes!, runningBytes!, 0])
    expect(steps.map((step) => step.eventType)).toEqual(["tool.execution_output.recorded", "queue.state.changed"])
    expect(payloads("tool.execution_output.recorded")).toEqual([{ toolUseId: "call-2", output: "other call" }, { toolUseId: "call-1", output: "settled" }])
    expect(payloads("queue.state.changed")).toEqual([{ status: "paused" }])
    expect(bounds["tool.execution_output.recorded"]).toBe(Math.max(...positions("tool.execution_output.recorded")))

    // A later run plans only what landed since: the family with a new row
    // deletes the row it supersedes, and the family with none takes no step.
    steps.length = 0
    pending.length = 0
    const [otherCallBytes] = payloadBytes("tool.execution_output.recorded")
    appendOutput("session-a", "call-2", "other settled")
    expect((await prune()).rowsDeleted).toBe(1)
    expect(steps.map((step) => step.eventType)).toEqual(["tool.execution_output.recorded"])
    expect(pending).toEqual([otherCallBytes!, 0])
    expect(payloads("tool.execution_output.recorded")).toEqual([{ toolUseId: "call-1", output: "settled" }, { toolUseId: "call-2", output: "other settled" }])
  })

  test("a superseded step keeps a row whose newer value is gone, and refuses a history family", () => {
    appendOutput("session-a", "call-1", "tail one")
    appendOutput("session-a", "call-1", "settled")
    const [older, newer] = positions("tool.execution_output.recorded")
    const db = new Database(dbPath)
    db.query("delete from event where position = ?1").run(newer!)
    db.close()

    expect(deleteSupersededStep(dbPath, { eventType: "tool.execution_output.recorded", positions: [older!] })).toBe(0)
    expect(payloads("tool.execution_output.recorded")).toEqual([{ toolUseId: "call-1", output: "tail one" }])
    expect(() => deleteSupersededStep(dbPath, { eventType: "tool.result.recorded", positions: [older!] })).toThrow("tool.result.recorded is not a replace-latest fact family")
  })
})

describe("space reclaim", () => {
  test("a vacuum moves an existing store to incremental mode, and idle steps then give freed pages back", () => {
    insertRetiredRows("reclaim", 8)
    expect(incrementalVacuumStep(dbPath, INCREMENTAL_VACUUM_STEP_PAGES)).toBe(0)
    expect(readStoreUsage(dbPath, 0)?.incremental).toBe(false)

    const sizeBefore = readEventStoreMaintenanceStats(dbPath).dbFileSize
    expect(pruneRetiredFactFamilies(dbPath).rowsDeleted).toBe(8)
    expect(readEventStoreMaintenanceStats(dbPath).dbFileSize).toBeGreaterThanOrEqual(sizeBefore * 0.9)
    const pruned = readStoreUsage(dbPath, 0)!
    expect(pruned.reclaimableBytes).toBeGreaterThan(4 * 1024 * 1024)
    // Without the mode, a step frees nothing: only the explicit command converts.
    expect(incrementalVacuumStep(dbPath, INCREMENTAL_VACUUM_STEP_PAGES)).toBe(0)

    // A rebuild runs on a closed store.
    store.close()
    const flywheel = openExistingContainedDirectory(tmpDir, [".flywheel"])!
    expect(vacuumEventStore(flywheel, dbPath)).toMatchObject({ storeFound: true, skippedReason: "below-threshold" })
    const vacuum = vacuumEventStore(flywheel, dbPath, { force: true })
    flywheel.close()
    store = createSqliteEventStore(dbPath)
    expect(vacuum.skippedReason).toBeUndefined()
    expect(vacuum.after!.dbFileSize).toBeLessThan(sizeBefore / 2)
    const converted = readStoreUsage(dbPath, 0)!
    expect(converted.incremental).toBe(true)
    expect(converted.storeBytes).toBeLessThan(pruned.storeBytes / 2)

    insertRetiredRows("reclaim-again", 4)
    pruneRetiredFactFamilies(dbPath)
    const freeBefore = readEventStoreSizeStats(dbPath).freelistCount
    expect(freeBefore).toBeGreaterThan(INCREMENTAL_VACUUM_STEP_PAGES)
    // The state Worker's writer keeps its connection open, so no close checkpoints the WAL.
    const writer = new Database(dbPath)
    try {
      writer.query("select count(*) from event").get()
      const fileBefore = statSync(dbPath).size
      expect(incrementalVacuumStep(dbPath, INCREMENTAL_VACUUM_STEP_PAGES)).toBe(INCREMENTAL_VACUUM_STEP_PAGES)
      expect(readEventStoreSizeStats(dbPath).freelistCount).toBe(freeBefore - INCREMENTAL_VACUUM_STEP_PAGES)
      while (incrementalVacuumStep(dbPath, INCREMENTAL_VACUUM_STEP_PAGES) === INCREMENTAL_VACUUM_STEP_PAGES) { /* until the free list is empty */ }
      expect(readEventStoreSizeStats(dbPath).freelistCount).toBe(0)
      // The step that empties the free list checkpoints, so the file shrinks while the project stays idle.
      expect(statSync(dbPath).size).toBeLessThan(fileBefore - freeBefore * 4096 / 2)
    } finally {
      writer.close()
    }
  })

  test("usage counts free pages, retired payload, and the superseded bytes its caller planned as reclaimable", () => {
    insertRetiredRows("usage", 2)
    const usage = readStoreUsage(dbPath, 0)!
    expect(usage.reclaimableBytes).toBeGreaterThanOrEqual(2 * 1024 * 1024)
    expect(usage.liveBytes).toBeGreaterThan(usage.reclaimableBytes)
    const planned = readStoreUsage(dbPath, 3 * 1024 * 1024)!
    expect(planned.supersededBytes).toBe(3 * 1024 * 1024)
    expect(planned.reclaimableBytes).toBe(usage.reclaimableBytes + 3 * 1024 * 1024)
    expect(readStoreUsage(join(tmpDir, "absent.sqlite"), 0)).toBeUndefined()
  })
})

/** Rows of one megabyte each in a retired family, inserted in SQL so the
 *  fixture allocates real pages without host JSON encoding. */
function insertRetiredRows(sessionId: string, count: number): void {
  const db = new Database(dbPath)
  try {
    db.transaction(() => {
      db.query("insert into event_sequence (aggregate_id, seq) values (?1, ?2)").run(`session:${sessionId}`, count)
      db.query(`
        with recursive n(i) as (select 0 union all select i + 1 from n where i < $last)
        insert into event (id, aggregate_id, seq, type, version, timestamp, actor, session_id, payload)
        select $session || '-' || i, 'session:' || $session, i + 1, 'model.stream.event_observed', 1, 1000 + i, 'provider', $session, $payload from n
      `).run({ $last: count - 1, $session: sessionId, $payload: JSON.stringify({ blob: "x".repeat(1024 * 1024) }) })
    })()
  } finally {
    db.close()
  }
}

function positions(type: string): number[] {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.query<{ position: number }, [string]>("select position from event where type = ?1 order by position").all(type).map((row) => row.position)
  } finally {
    db.close()
  }
}

function payloadBytes(type: string): number[] {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.query<{ bytes: number }, [string]>("select length(payload) as bytes from event where type = ?1 order by position").all(type).map((row) => row.bytes)
  } finally {
    db.close()
  }
}

function appendOutput(sessionId: string, toolUseId: string, output: unknown, contentRows?: ToolContentRow[]): void {
  store.append({
    aggregateId: `session:${sessionId}`,
    type: "tool.execution_output.recorded",
    version: typeof output === "string" ? 3 : 4,
    timestamp: 1_000,
    actor: "flywheel",
    sessionId,
    payload: { toolUseId, output },
    ...(contentRows ? { contentRows } : {}),
  })
}

function contentRow(text: string): ToolContentRow {
  const content = text.repeat(400)
  return { sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"), content, bytes: Buffer.byteLength(content) }
}

function reference(row: ToolContentRow): EventPayload {
  return { sha256: row.sha256, bytes: row.bytes, preview: row.content.slice(0, 20) }
}

function payloads(type: string): unknown[] {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.query<{ payload: string }, [string]>("select payload from event where type = ?1 order by position").all(type).map((row) => JSON.parse(row.payload))
  } finally {
    db.close()
  }
}

function storedContent(): string[] {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.query<{ key: string }, []>("select session_id || ':' || sha256 as key from tool_content").all().map((row) => row.key).sort()
  } finally {
    db.close()
  }
}

describe("startup maintenance store reads", () => {
  test("size stats read only the file and page headers, never event rows", () => {
    // A file with no event table: the row-summarizing read cannot run here,
    // while the size read has everything it needs.
    const bare = join(tmpDir, "bare.sqlite")
    const db = new Database(bare)
    db.exec("create table unrelated (value text)")
    db.close()

    expect(() => readEventStoreMaintenanceStats(bare)).toThrow()
    const stats = readEventStoreSizeStats(bare)
    expect(stats.storeFound).toBe(true)
    expect(stats.dbFileSize).toBeGreaterThan(0)
    expect(stats.pageSize).toBeGreaterThan(0)
    expect(stats.reclaimableBytes).toBe(0)
    expect(readEventStoreSizeStats(join(tmpDir, "absent.sqlite")).storeFound).toBe(false)
  })
})
