/** What one start decides about the state generation it finds: it opens the
 *  generations this release reads, creates one where there is none, and refuses
 *  anything else with its exact layout kept. */

import { afterEach, describe, expect, it } from "bun:test"
import { CONTAINMENT_REFUSAL } from "../../../helpers/containment-refusal.js"
import { POSIX_FILE_MODES } from "../../../helpers/posix-modes.js"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Worker } from "node:worker_threads"
import { extractContent } from "../../../../src/infra/substrate/runtime-facts/tool-content.js"
import { planSessionContent } from "../../../../src/infra/substrate/session-content.js"
import type { LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { CREATED_STATE_EPOCH, NEWEST_READABLE_STATE_EPOCH } from "../../../../src/orchestration/workspace-state/workspace-state-generation.js"
import { ServeStartupFailure, startRefusalOf } from "../../../../src/protocol/runtime/serve-handshake.js"
import { openContainedDirectory } from "../../../../src/infra/platform/files/descriptor-directory.js"
import { releaseLockSyncIn } from "../../../../src/infra/process/locks/lock-steps.js"
import { LockRefusal, tryAcquireLockSyncIn } from "../../../../src/infra/process/locks/ownership-file-lock.js"
import { testDirectories } from "../../../helpers/directories.js"
import { contentForms, storeFrames } from "../../../helpers/stored-content.js"
import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import { startupPhase, type StartupReached } from "../../../../src/protocol/runtime/startup-steps.js"

const tmpRoot = path.join(os.tmpdir(), `flywheel-workspace-state-${process.pid}-${Date.now()}`)

/** A user-authored step file from before skill packages. */
const LEGACY_STEP = [
  "---",
  "name: Create Plan",
  "description: Turn a settled design into a spec.",
  "---",
  "Write the spec.",
].join("\n")

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe("prepareWorkspaceState", () => {
  it.each([
    { written: "an earlier epoch", prepare: (dbFile: string) => { stampEpoch(dbFile, 1) }, epoch: 1 },
    { written: "no epoch stamp", prepare: () => {}, epoch: 0 },
    ...[CREATED_STATE_EPOCH, NEWEST_READABLE_STATE_EPOCH].map((epoch) => ({
      written: `readable epoch ${epoch} and the content schema of v0.0.12`,
      prepare: (dbFile: string) => {
        stampEpoch(dbFile, epoch)
        const db = new Database(dbFile)
        try {
          db.exec("ALTER TABLE tool_content DROP COLUMN session_content_node")
        } finally {
          db.close()
        }
      },
      epoch,
    })),
  ])("refuses a store of an earlier release with $written, names the remedy, and leaves every byte as it was", async ({ prepare, epoch }) => {
    const directories = makeWorkspace()
    const baseDir = directories.projectRoot
    const dbFile = resolveEventStoreDbFile(baseDir)
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    await seedChatSession(baseDir, dbFile)
    prepare(dbFile)
    fs.writeFileSync(path.join(flywheelDir(baseDir), "session-summary.sqlite"), "old session-summary.sqlite")
    writeUnder(path.join(flywheelDir(baseDir), "agent-outputs", "chat"), "read_1.txt", "crumb")
    if (epoch !== 0) {
      const source = path.join(baseDir, "source.sqlite")
      fs.copyFileSync(dbFile, source)
      const db = new Database(source)
      try {
        db.exec("pragma journal_mode = wal; create table pending (id integer)")
        for (const suffix of ["", "-wal", "-shm"]) {
          fs.copyFileSync(source + suffix, dbFile + suffix)
          if (POSIX_FILE_MODES) fs.chmodSync(dbFile + suffix, 0o640)
        }
      } finally {
        db.close()
      }
    }
    if (POSIX_FILE_MODES) fs.chmodSync(flywheelDir(baseDir), 0o750)
    const before = stateSnapshot(baseDir)

    // A second start meets the same state, so neither may change it.
    for (const start of ["first", "second"]) {
      const refused = refusalOf(directories)
      expect(refused, start).toMatchObject({ message: expect.stringContaining("Move the .flywheel folder of the project aside, then open the project again") })
      expect(startRefusalOf(refused), start).toEqual({ kind: "state-from-older-release", stateEpoch: epoch })
      expect(stateSnapshot(baseDir), start).toEqual(before)
    }
  })

  it("preserves both chats and the current epoch when one chat has invalid replay data", async () => {
    const directories = makeWorkspace()
    const baseDir = directories.projectRoot
    const prepared = prepareWorkspaceState(directories)
    const store = createSqliteEventStore(prepared.dbFile)
    let healthyId: string
    let sessionId: string
    try {
      const manager = createSessionManager({ projectRoot: baseDir, executionCwd: baseDir, store })
      healthyId = await manager.createChat({ name: "Healthy" })
      sessionId = await manager.createChat({ name: "Invalid snapshot" })
      store.append({
        aggregateId: `session:${sessionId}`,
        type: "output.snapshot.recorded",
        version: 3,
        timestamp: 1,
        actor: "flywheel",
        sessionId,
        payload: {
          blocks: [{ kind: "text", content: "stale block without id", timestamp: 1 }],
        },
      })
    } finally {
      store.close()
      prepared.generation.release()
    }

    const result = prepareWorkspaceState(directories)

    const reopened = createSqliteEventStore(result.dbFile)
    try {
      expect(readEpoch(result.dbFile)).toBe(CREATED_STATE_EPOCH)
      expect(fs.existsSync(path.join(flywheelDir(baseDir), "sessions", sessionId))).toBe(true)
      const manager = createSessionManager({ projectRoot: baseDir, executionCwd: baseDir, store: reopened })
      expect((await manager.listMetadata()).sessions.map(({ id }) => id).sort()).toEqual([healthyId, sessionId].sort())
    } finally {
      reopened.close()
      result.generation.release()
    }
  })

  it("refuses orphaned workspace members, which prove no epoch, and leaves their layout exactly as it was", () => {
    const directories = makeWorkspace()
    const baseDir = directories.projectRoot
    const dbFile = resolveEventStoreDbFile(baseDir)
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    fs.writeFileSync(`${dbFile}-wal`, "orphan log")
    fs.writeFileSync(`${dbFile}-shm`, "orphan shared memory")
    writeUnder(path.join(flywheelDir(baseDir), "sessions", "stale-session"), "blocks.json", "[]")
    writeUnder(path.join(flywheelDir(baseDir), "agent-outputs", "stale-session"), "read_1.txt", "crumb")

    expect(() => prepareWorkspaceState(directories))
      .toThrow("orphaned workspace members without an event store: flywheel.sqlite-wal, flywheel.sqlite-shm, sessions, agent-outputs")

    expect(fs.existsSync(dbFile)).toBe(false)
    expect(fs.readFileSync(`${dbFile}-wal`, "utf8")).toBe("orphan log")
    expect(fs.readFileSync(path.join(flywheelDir(baseDir), "sessions", "stale-session", "blocks.json"), "utf8")).toBe("[]")
    expect(stateEntries(baseDir)).toEqual(["agent-outputs", "flywheel.sqlite-shm", "flywheel.sqlite-wal", "sessions"])
  })

  it("refuses a database it cannot open, and discards none of its bytes", () => {
    const directories = makeWorkspace()
    const baseDir = directories.projectRoot
    const dbFile = resolveEventStoreDbFile(baseDir)
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    const corrupt = Buffer.from("not a sqlite database")
    fs.writeFileSync(dbFile, corrupt)

    expect(() => prepareWorkspaceState(directories)).toThrow("event store could not be opened")

    expect(fs.readFileSync(dbFile)).toEqual(corrupt)
    expect(stateEntries(baseDir)).toEqual(["flywheel.sqlite"])
  })

  it("opens a workspace without changing user or project step files", () => {
    const projectRoot = makeWorkspace().projectRoot
    const accountHome = path.join(tmpRoot, "home")
    const userDataRoot = flywheelDir(accountHome)
    const roots = [userDataRoot, flywheelDir(projectRoot)]
    for (const root of roots) writeUnder(path.join(root, "steps", "flywheel"), "plan-create.md", LEGACY_STEP)

    const directories = { projectRoot, accountHome, userDataRoot }
    prepareWorkspaceState(directories).generation.release()

    for (const root of roots) {
      expect(fs.readFileSync(path.join(root, "steps", "flywheel", "plan-create.md"), "utf8")).toBe(LEGACY_STEP)
      expect(fs.existsSync(path.join(root, "skills"))).toBe(false)
    }
  })

  it("refuses the first generation that it cannot read, which a newer release wrote, and leaves every byte as it was", async () => {
    const directories = makeWorkspace()
    const baseDir = directories.projectRoot
    const dbFile = resolveEventStoreDbFile(baseDir)
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    await seedChatSession(baseDir, dbFile)
    stampEpoch(dbFile, 4)
    const before = stateSnapshot(baseDir)

    // Only a later release stamps a higher epoch, so the refusal names that
    // cause for the person instead of the lane reset, which cannot open it.
    const refused = refusalOf(directories)
    expect(refused).toMatchObject({ message: "workspace state cannot be prepared: a newer release wrote workspace state epoch 4; this release reads no epoch above 3" })
    expect(startRefusalOf(refused)).toEqual({ kind: "state-from-newer-release", stateEpoch: 4, readableEpoch: 3 })

    expect(stateSnapshot(baseDir)).toEqual(before)
  })

  it("opens a store that a newer release raised to generation 3, reads its frames, writes plain text into it, and raises or lowers no store", () => {
    const directories = makeWorkspace()
    const append = (store: LocalSqliteEventStore, text: string) => {
      const extracted = extractContent(text)
      if (extracted.kind !== "reference") throw new Error("expected text above the inline limit")
      store.append({
        aggregateId: "session:s", sessionId: "s", type: "tool.execution_output.recorded", version: 4, actor: "flywheel", timestamp: 1,
        payload: { toolUseId: text.slice(0, 5), output: extracted.reference }, contentRows: [extracted.row],
      })
      return extracted.reference.sha256
    }
    /** One open of the project, and the epoch that it leaves. */
    const open = <T>(work: (store: LocalSqliteEventStore, db: Database) => T): [T, number] => {
      const { dbFile, generation } = prepareWorkspaceState(directories)
      const store = createSqliteEventStore(dbFile)
      const db = new Database(dbFile)
      try {
        return [work(store, db), readEpoch(dbFile)]
      } finally {
        db.close()
        store.close()
        generation.release()
      }
    }
    const [first, second] = ["first output line\n".repeat(300), "second output line\n".repeat(300)]

    const [framed, created] = open((store, db) => {
      const sha256 = append(store, first)
      storeFrames(db)
      return sha256
    })
    expect(created).toBe(CREATED_STATE_EPOCH)
    stampEpoch(resolveEventStoreDbFile(directories.projectRoot), NEWEST_READABLE_STATE_EPOCH)

    const node = planSessionContent("a staged node")
    const [plain, raised] = open((store) => {
      expect(store.toolContent.resolve("s", framed)).toBe(first)
      store.stageSessionContentNodes("s", node.nodes)
      return append(store, second)
    })
    expect(raised).toBe(NEWEST_READABLE_STATE_EPOCH)

    expect(open((store, db) => {
      expect(store.toolContent.resolve("s", plain)).toBe(second)
      return contentForms(db)
    })).toEqual([[{ sha256: framed, form: "blob" }, { sha256: node.reference.root, form: "text" }, { sha256: plain, form: "text" }], NEWEST_READABLE_STATE_EPOCH])
  })

  it("creates private workspace storage in incremental auto-vacuum mode", () => {
    const directories = makeWorkspace()
    const prepared = prepareWorkspaceState(directories)
    const store = createSqliteEventStore(prepared.dbFile)
    try {
      expect(readAutoVacuum(prepared.dbFile)).toBe(2)
      if (POSIX_FILE_MODES) expect(fs.statSync(path.dirname(prepared.dbFile)).mode & 0o777).toBe(0o700)
      if (POSIX_FILE_MODES) expect(fs.statSync(prepared.dbFile).mode & 0o777).toBe(0o600)
      for (const sidecar of [`${prepared.dbFile}-wal`, `${prepared.dbFile}-shm`]) {
        if (POSIX_FILE_MODES && fs.existsSync(sidecar)) expect(fs.statSync(sidecar).mode & 0o777).toBe(0o600)
      }
    } finally {
      store.close()
    }
  })

  it("removes the unfinished copy that an interrupted Reclaim storage run left, and keeps the store", () => {
    const directories = makeWorkspace()
    const { dbFile, generation } = prepareWorkspaceState(directories)
    generation.release()
    const store = createSqliteEventStore(dbFile)
    store.append({ aggregateId: "session:s", sessionId: "s", type: "test.fact", version: 1, actor: "flywheel", timestamp: 1, payload: {} })
    store.close()
    const { ino } = fs.statSync(dbFile)
    for (const suffix of ["", "-journal"]) fs.writeFileSync(`${dbFile}.rebuild${suffix}`, "unfinished")

    prepareWorkspaceState(directories).generation.release()

    expect(stateEntries(directories.projectRoot).filter((name) => name.startsWith("flywheel.sqlite"))).toEqual(["flywheel.sqlite"])
    expect(fs.statSync(dbFile).ino).toBe(ino)
    const reopened = createSqliteEventStore(dbFile)
    try { expect(reopened.read({ aggregateId: "session:s" })).toHaveLength(1) } finally { reopened.close() }
  })

  it("runs work as the sole owner of the generation only while no other process can become an owner", () => {
    const directories = makeWorkspace()
    const { generation } = prepareWorkspaceState(directories)
    const flywheel = openContainedDirectory(directories.projectRoot, [".flywheel"])
    const takeGate = () => tryAcquireLockSyncIn(flywheel, "project-generation.lock")
    try {
      expect(generation.ifSoleOwner(() => ({ startAdmitted: takeGate() !== undefined }))).toEqual({ startAdmitted: false })
      expect(() => generation.ifSoleOwner(() => { throw new Error("work failed") })).toThrow("work failed")

      const gate = takeGate()
      if (!gate) throw new Error("the gate is still held after the work")
      expect(generation.ifSoleOwner(() => "ran")).toBeNull()
      releaseLockSyncIn(flywheel, gate)

      const peer = prepareWorkspaceState(directories).generation
      expect(generation.ifSoleOwner(() => "ran")).toBeNull()
      peer.release()
      expect(generation.ifSoleOwner(() => "ran")).toBe("ran")
    } finally {
      flywheel.close()
      generation.release()
    }
  })

  it("refuses a workspace member that is a symlink and leaves what it points at alone", () => {
    const directories = makeWorkspace()
    const baseDir = directories.projectRoot
    const outside = path.join(tmpRoot, `outside-${crypto.randomUUID()}.wal`)
    fs.writeFileSync(outside, "not ours")
    fs.mkdirSync(flywheelDir(baseDir), { recursive: true })
    fs.symlinkSync(outside, `${resolveEventStoreDbFile(baseDir)}-wal`)

    expect(() => prepareWorkspaceState(directories)).toThrow(CONTAINMENT_REFUSAL)
    expect(fs.readFileSync(outside, "utf8")).toBe("not ours")
    expect(fs.existsSync(resolveEventStoreDbFile(baseDir))).toBe(false)
  })

  it("refuses a session tree that is a symlink and moves nothing outside the project", () => {
    const directories = makeWorkspace()
    const baseDir = directories.projectRoot
    const outside = path.join(tmpRoot, `outside-${crypto.randomUUID()}`)
    writeUnder(outside, "evidence.txt", "not ours")
    fs.mkdirSync(flywheelDir(baseDir), { recursive: true })
    fs.symlinkSync(outside, path.join(baseDir, ".flywheel", "sessions"))

    expect(() => prepareWorkspaceState(directories)).toThrow(CONTAINMENT_REFUSAL)
    expect(fs.readFileSync(path.join(outside, "evidence.txt"), "utf8")).toBe("not ours")
    expect(fs.existsSync(resolveEventStoreDbFile(baseDir))).toBe(false)
  })

  it("adopts interrupted results and image messages in place once, leaving damaged rows untouched", () => {
    const directories = makeWorkspace()
    const { dbFile, generation } = prepareWorkspaceState(directories)
    generation.release()
    const store = createSqliteEventStore(dbFile)
    const base = { aggregateId: "session:s", sessionId: "s", actor: "flywheel", timestamp: 1 }
    const image = { type: "image", mediaType: "image/png", data: "AAAA" }
    const entry = { kind: "message", id: "u", parentId: null, timestamp: "2026-12-01T00:00:00Z", message: { kind: "user", content: [image] } }
    const before = store.appendBatch([
      { ...base, type: "tool.result.recorded", version: 1, payload: { toolUseId: "call", outcome: "interrupted" } },
      { ...base, type: "tool.result.recorded", version: 1, payload: {} },
      { ...base, aggregateId: "conversation:c", type: "chat.entries.appended", version: 3, payload: { conversationId: "c", entries: [entry] } },
      { ...base, aggregateId: "conversation:c", type: "chat.entries.corrected", version: 1, payload: { conversationId: "c", cause: "unmatched-tool-results", entries: [entry] } },
    ])
    store.close()
    const open = () => {
      prepareWorkspaceState(directories).generation.release()
      const reader = createSqliteEventStore(dbFile)
      try { return reader.read({}) } finally { reader.close() }
    }
    const after = open()
    expect(after.filter(row => row.sessionId === "s")).toMatchObject([
      { ...before[0], version: 3 }, before[1],
      ...before.slice(2).map(({ id, position, seq }, index) => ({ id, position, seq, version: index === 0 ? 9 : 2,
        payload: { entries: [{ message: { content: [{ type: "image_reference" }] } }] } })),
    ])
    expect(open()).toEqual(after)
  })

  it("reruns upgrades only for new facts or changed passes", async () => {
    const directories = makeWorkspace()
    const dbFile = seededWorkspace(directories, seedEarlierMemoryWrite)

    const open = () => {
      const upgrades: StartupReached[] = []
      const prepared = prepareWorkspaceState(directories, (reached) => { upgrades.push(reached) })
      prepared.generation.release()
      return upgrades.map(startupPhase)
    }

    const first = open()
    expect(first.length).toBeGreaterThan(0)
    expectMemoryWriteUpgradedOnce(dbFile)
    expect(first[0]!.label).toBe(`Upgrading stored facts, pass 1 of ${first.length}: sessions in a retired format`)
    const progress = startupPhase({ step: "stored-facts" }).progress
    for (const [index, phase] of first.entries()) {
      expect(phase.label).toStartWith(`Upgrading stored facts, pass ${index + 1} of ${first.length}: `)
      expect(phase.progress).toEqual(progress)
    }

    // Nothing appended since: no pass runs, and the store gains no row.
    const head = headPosition(dbFile)
    expect(open()).toEqual([])
    expect(headPosition(dbFile)).toBe(head)

    // A new fact can need an upgrade, so every pass looks again.
    const store = createSqliteEventStore(dbFile)
    try {
      await createSessionManager({ projectRoot: directories.projectRoot, executionCwd: directories.projectRoot, store }).createChat({ name: "Chat" })
    } finally {
      store.close()
    }
    expect(open()).toEqual(first)
    expect(open()).toEqual([])

    // A release that adds a pass has not examined the store with it yet.
    const db = new Database(dbFile)
    try {
      db.query("update event set payload = json_remove(payload, '$.passes[0]') where type = 'workspace.facts.settled'").run()
    } finally {
      db.close()
    }
    expect(open()).toEqual(first)

    // A release that renames a pass's label, as it does when the pass changes
    // its id to examine rows below its old watermark, runs that pass again.
    const settle = new Database(dbFile)
    try {
      settle.query("update event set payload = json_set(payload, '$.passes[0]', 'earlier label') where type = 'workspace.facts.settled'").run()
    } finally {
      settle.close()
    }
    expect(open()).toEqual(first)
  })

  it("upgrades each earlier fact once when two starts race", async () => {
    const directories = makeWorkspace()
    const dbFile = seededWorkspace(directories, seedEarlierMemoryWrite)

    await raceWithSecondStart(directories)

    expectMemoryWriteUpgradedOnce(dbFile)
  })
})

/** One prepared workspace holding the facts `seed` writes, with its generation
 *  released: every case below prepares it again, and a lease left open reads as
 *  a live owner of the generation that start inspects. */
function seededWorkspace(directories: ProjectDirectories, seed: (dbFile: string) => void): string {
  const prepared = prepareWorkspaceState(directories)
  try {
    seed(prepared.dbFile)
  } finally {
    prepared.generation.release()
  }
  return prepared.dbFile
}

/** Seed one chat session into the database at `dbFile`, unstamped.
 *
 *  The facts are written into a workspace of their own and the settled file is
 *  copied into place, because a closed store's prepared statements keep its
 *  connection alive until they are collected. The copy is a file this process
 *  has never opened, which is what a start finds. */
async function seedChatSession(baseDir: string, dbFile: string): Promise<void> {
  const seedRoot = path.join(baseDir, "seed")
  const seedFile = path.join(seedRoot, "flywheel.sqlite")
  fs.mkdirSync(seedRoot, { recursive: true })
  const store = createSqliteEventStore(seedFile)
  try {
    await createSessionManager({ projectRoot: seedRoot, executionCwd: seedRoot, store }).createChat({ name: "Chat" })
  } finally {
    // Closing folds the write-ahead log back into the file, so the copy below
    // carries every fact the seed wrote.
    store.close()
  }
  fs.copyFileSync(seedFile, dbFile)
  fs.rmSync(seedRoot, { recursive: true, force: true })
}

/** A memory write as version 3 recorded it, without its changes. */
function seedEarlierMemoryWrite(dbFile: string): void {
  const store = createSqliteEventStore(dbFile)
  try {
    store.append({
      aggregateId: "session:earlier",
      type: "memory.written",
      version: 3,
      timestamp: 1,
      actor: "agent",
      sessionId: "earlier",
      payload: {
        target: "project",
        action: "add",
        origin: { kind: "agent", sessionId: "earlier" },
        identity: { kind: "recorded", mutationId: "mutation-1" },
        contentHash: "hash",
      },
    })
  } finally {
    store.close()
  }
}

type StartOutcome = "admitted" | "refused"

/** Prepare the workspace from a second thread while this one prepares it too,
 *  and require that at least one of the two starts was admitted.
 *
 *  A start waits for the generation gate only through the lock ladder, about
 *  two seconds (`acquireLockSyncIn`). A peer whose migrations hold the gate
 *  longer, as on a loaded machine, refuses the waiting start with a
 *  `LockRefusal` that clears itself, and that refusal changes nothing in the
 *  store. Either way the admitted start must upgrade the fact in place. */
async function raceWithSecondStart(directories: ProjectDirectories): Promise<void> {
  const worker = new Worker(new URL("fixtures/prepare-workspace-state-worker.ts", import.meta.url), {
    workerData: { directories },
  })
  try {
    const outcomes = await new Promise<StartOutcome[]>((resolve, reject) => {
      let own: StartOutcome | undefined
      worker.on("error", reject)
      worker.on("message", (message: { ready?: boolean; outcome?: StartOutcome | "failed"; error?: string }) => {
        if (message.ready) {
          worker.postMessage("prepare", [])
          try {
            prepareWorkspaceState(directories).generation.release()
            own = "admitted"
          } catch (error) {
            if (!(error instanceof LockRefusal && error.clearsItself)) return reject(error)
            own = "refused"
          }
          return
        }
        if (message.outcome === "failed" || message.outcome === undefined) reject(new Error(message.error ?? "second start failed"))
        else if (own) resolve([own, message.outcome])
      })
    })
    expect(outcomes).toContain("admitted")
  } finally {
    await worker.terminate()
  }
}

function expectMemoryWriteUpgradedOnce(dbFile: string): void {
  const db = new Database(dbFile, { readonly: true })
  try {
    const payloads = (type: string) => db.query<{ version: number; payload: string }, [string]>("select version, payload from event where type = ?").all(type)
      .map(({ version, payload }) => ({ version, payload: JSON.parse(payload) }))
    expect(payloads("memory.written")).toMatchObject([{ version: 4, payload: { changes: { kind: "unrecorded" } } }])
    expect(payloads("workspace.facts.migrated").filter(({ payload }) => payload.migrationId === "memory-written-v4")).toMatchObject([{ payload: { repaired: 1 } }])
  } finally {
    db.close()
  }
}

/** A fresh workspace and the directory authorities startup would publish for
 *  it. Each case owns its own project root and its own account state. */
function makeWorkspace(): ProjectDirectories {
  const dir = path.join(tmpRoot, crypto.randomUUID())
  fs.mkdirSync(dir, { recursive: true })
  return testDirectories(dir)
}

function flywheelDir(baseDir: string): string {
  return path.join(baseDir, ".flywheel")
}

/** Everything the project holds that is not the generation gate, sorted. */
function stateEntries(baseDir: string): string[] {
  return fs.readdirSync(flywheelDir(baseDir)).filter((name) => !name.startsWith("project-generation.lock")).sort()
}

function writeUnder(directory: string, name: string, content: string): void {
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, name), content)
}

/** The failure of a start that refuses the workspace, or undefined when it opens. */
function refusalOf(directories: ProjectDirectories): ServeStartupFailure | undefined {
  try {
    prepareWorkspaceState(directories).generation.release()
    return undefined
  } catch (error) {
    if (error instanceof ServeStartupFailure) return error
    throw error
  }
}

function stateSnapshot(baseDir: string) {
  const root = flywheelDir(baseDir)
  const files = fs.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => !name.startsWith("project-generation.lock"))
  return Object.fromEntries([".", ...files].map((name) => {
    const file = path.join(root, name)
    const stat = fs.statSync(file)
    return [name, { mode: stat.mode, bytes: stat.isFile() ? fs.readFileSync(file) : undefined }]
  }))
}

/** Stamp one database, creating it when it is not there yet, and leave it at
 *  rest, as a stopped release does: an uncheckpointed write-ahead log is a
 *  live writer's state. */
function stampEpoch(dbFile: string, epoch: number): void {
  const db = new Database(dbFile, { create: true })
  try {
    db.exec(`PRAGMA user_version = ${epoch}`)
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  } finally {
    db.close()
  }
}

function headPosition(dbFile: string): number {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<{ position: number }, []>("select coalesce(max(position), 0) as position from event").get()?.position ?? 0
  } finally {
    db.close()
  }
}

function readAutoVacuum(dbFile: string): number | undefined {
  const db = new Database(dbFile, { readonly: true })
  try {
    return db.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()?.auto_vacuum
  } finally {
    db.close()
  }
}

function readEpoch(dbFile: string): number {
  const db = new Database(dbFile)
  try {
    const row = db.query<{ user_version?: unknown }, []>("PRAGMA user_version").get()
    return typeof row?.user_version === "number" ? row.user_version : 0
  } finally {
    db.close()
  }
}
