import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { asAsyncEventReadSurface, type EventPayload } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { memoryJournal } from "../../../../../src/orchestration/modules/learning/curation/memory-journal.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { parseSessionFact } from "../../../../../src/orchestration/session/persistence/session-fact-registry.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { migrateMemoryWrittenFacts } from "../../../../../src/orchestration/modules/learning/migrations/memory-written.js"
import { recordFactPassSettlement } from "../../../../../src/orchestration/workspace-state/migrations/engine.js"
interface UnknownObject {
  [key: string]: unknown
}

const tmpRoot = path.join(os.tmpdir(), `flywheel-memory-written-migration-${process.pid}-${Date.now()}`)

afterEach(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))

describe("migrateMemoryWrittenFacts", () => {
  it("keeps a deleted session's version-3 write in the journal with unrecorded changes", async () => {
    const dbFile = makeDbFile()
    seedWrite(dbFile, "legacy", 3, legacyV3Payload())
    seedWrite(dbFile, "current", 4, currentPayload())
    const store = createSqliteEventStore(dbFile)
    try {
      store.append({ aggregateId: "session:legacy", sessionId: "legacy", timestamp: 2, type: "session.deleted", version: 1, actor: "flywheel", payload: { lastUpdated: new Date(2).toISOString() } })
    } finally { store.close() }
    const before = memoryRows(dbFile)

    expect(migrateMemoryWrittenFacts(dbFile)).toEqual({ repaired: 1 })

    const after = memoryRows(dbFile)
    const reopened = createSqliteEventStore(dbFile)
    try {
      expect((await memoryJournal(asAsyncEventReadSurface(reopened)).replay()).writes).toHaveLength(2)
    } finally { reopened.close() }
    expect(withoutVersionAndPayload(after[0]!)).toEqual(withoutVersionAndPayload(before[0]!))
    expect(after[0]?.version).toBe(4)
    expect(JSON.parse(after[0]?.payload ?? "{}")).toEqual({ ...legacyV3Payload(), changes: { kind: "unrecorded" } })
    expect(after[1]).toEqual(before[1]!)
    expect(migrationFacts(dbFile)).toEqual([{
      migrationId: "memory-written-v4",
      factTypes: ["memory.written"],
      repaired: 1,
    }])

    const afterFirst = eventRows(dbFile)

    expect(migrateMemoryWrittenFacts(dbFile)).toEqual({ repaired: 0 })
    expect(eventRows(dbFile)).toEqual(afterFirst)
  })

  it("rolls back all rows and the migration fact when one legacy payload is malformed", () => {
    const dbFile = makeDbFile()
    seedWrite(dbFile, "valid", 3, legacyV3Payload())
    seedWrite(dbFile, "malformed", 3, { ...legacyV3Payload(), target: "workspace" })
    const before = eventRows(dbFile)

    expect(() => migrateMemoryWrittenFacts(dbFile)).toThrow()
    expect(eventRows(dbFile)).toEqual(before)
    expect(migrationFacts(dbFile)).toEqual([])
  })

  it("rejects a legacy envelope whose actor contradicts its origin", () => {
    const dbFile = makeDbFile()
    seedWrite(dbFile, "legacy", 3, legacyV3Payload(), "user")
    const before = eventRows(dbFile)

    expect(() => migrateMemoryWrittenFacts(dbFile)).toThrow()
    expect(eventRows(dbFile)).toEqual(before)
    expect(migrationFacts(dbFile)).toEqual([])
  })

  it("upgrades a version-3 write in a workspace that the version-3 pass already settled", () => {
    const projectRoot = path.join(tmpRoot, crypto.randomUUID())
    fs.mkdirSync(projectRoot, { recursive: true })
    const directories = testDirectories(projectRoot)
    const seeded = prepareWorkspaceState(directories)
    const dbFile = seeded.dbFile
    seeded.generation.release()
    seedWrite(dbFile, "current", 4, currentPayload())
    prepareWorkspaceState(directories).generation.release()
    seedWrite(dbFile, "v3", 3, legacyV3Payload())
    // The settlement an earlier release recorded: its passes under their
    // labels then, at the head that holds the version-3 write.
    const settled = eventRows(dbFile).filter(({ type }) => type === "workspace.facts.settled").at(-1)
    const passes: string[] = JSON.parse(settled?.payload ?? "{}").passes
    const head = memoryRows(dbFile).at(-1)?.position ?? 0
    recordFactPassSettlement(dbFile, passes.map((label) => label === "memory facts v4" ? "memory facts" : label), head)

    prepareWorkspaceState(directories).generation.release()

    const after = memoryRows(dbFile)
    expect(after.map(({ version }) => version)).toEqual([4, 4])
    expect(JSON.parse(after[1]?.payload ?? "{}")).toEqual({ ...legacyV3Payload(), changes: { kind: "unrecorded" } })
    expect(migrationFacts(dbFile)).toContainEqual({ migrationId: "memory-written-v4", factTypes: ["memory.written"], repaired: 1 })
  })

  it("makes the migrated fact readable by the strict session fact parser", () => {
    const projectRoot = path.join(tmpRoot, crypto.randomUUID())
    fs.mkdirSync(projectRoot, { recursive: true })
    const directories = testDirectories(projectRoot)
    const seeded = prepareWorkspaceState(directories)
    const dbFile = seeded.dbFile
    const store = createSqliteEventStore(dbFile)
    try {
      store.append({
        aggregateId: "session:legacy",
        type: "memory.written",
        version: 3,
        timestamp: 1,
        actor: "agent",
        sessionId: "legacy",
        payload: legacyV3Payload(),
      })
    } finally {
      store.close()
      seeded.generation.release()
    }

    const migrated = prepareWorkspaceState(directories)
    const reopened = createSqliteEventStore(dbFile)
    try {
      const [event] = reopened.read({ aggregateId: "session:legacy" })
      const fact = parseSessionFact({
        type: event?.type,
        version: event?.version,
        actor: event?.actor,
        payload: event?.payload,
      })
      expect(fact.type).toBe("memory.written")
      expect(fact.payload).toEqual({ ...legacyV3Payload(), changes: { kind: "unrecorded" } })
    } finally {
      reopened.close()
      migrated.generation.release()
    }
  })
})

interface EventRow {
  position: number
  id: string
  aggregateId: string
  seq: number
  type: string
  version: number
  payload: string
}

function legacyV3Payload(): UnknownObject {
  return {
    target: "project",
    action: "add",
    origin: { kind: "agent", sessionId: "sess-1" },
    identity: { kind: "recorded", mutationId: "mutation-v3" },
    contentHash: "a".repeat(64),
  }
}

function currentPayload(): UnknownObject {
  return {
    ...legacyV3Payload(),
    identity: { kind: "recorded", mutationId: "mutation-current" },
    changes: { kind: "recorded", previousContentHash: null, added: [{ content: "Repo uses bun.", protected: false }], removed: [] },
  }
}

function makeDbFile(): string {
  const dir = path.join(tmpRoot, crypto.randomUUID())
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, "flywheel.sqlite")
}

function seedWrite(dbFile: string, sessionId: string, version: number, payload: EventPayload, actor = "agent"): void {
  const store = createSqliteEventStore(dbFile)
  try {
    store.append({
      aggregateId: `session:${sessionId}`,
      type: "memory.written",
      version,
      timestamp: 1,
      actor,
      sessionId,
      payload,
    })
  } finally {
    store.close()
  }
}

function eventRows(dbFile: string): EventRow[] {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<EventRow, []>(`
      select position, id, aggregate_id as aggregateId, seq, type, version, payload
      from event order by position
    `).all()
  } finally {
    db.close()
  }
}

function memoryRows(dbFile: string): EventRow[] {
  return eventRows(dbFile).filter(({ type }) => type === "memory.written")
}

function withoutVersionAndPayload(row: EventRow): Omit<EventRow, "version" | "payload"> {
  const { version: _version, payload: _payload, ...identity } = row
  return identity
}

function migrationFacts(dbFile: string): UnknownObject[] {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<{ payload: string }, []>(
      "select payload from event where type = 'workspace.facts.migrated' order by position",
    ).all().map(({ payload }) => JSON.parse(payload))
  } finally {
    db.close()
  }
}
