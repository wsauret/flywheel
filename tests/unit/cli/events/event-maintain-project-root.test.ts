import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { selectStartupDirectories } from "../../../../src/infra/projects/startup-selection.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import { DebugLog } from "../../../../src/infra/diagnostics/debug-log.js"
import { hasRequestIndex } from "../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { runMaintain } from "../../../../src/cli/events/event-maintain.js"
import { openExistingContainedDirectory } from "../../../../src/infra/platform/files/descriptor-directory.js"
import { registerSharedHolderIn, releaseSharedHolderIn } from "../../../../src/infra/process/locks/lock-steps.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { acquireProjectStateGeneration } from "../../../../src/orchestration/workspace-state/project-state-lease.js"
import { CREATED_STATE_EPOCH } from "../../../../src/orchestration/workspace-state/workspace-state-generation.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

const created: string[] = []

function repository(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "flywheel-maintain-")))
  created.push(dir)
  mkdirSync(join(dir, ".git"), { recursive: true })
  return dir
}

/** A closed store at the project's own path, stamped with `epoch`. */
function closedStore(root: string, epoch = CREATED_STATE_EPOCH): string {
  const dbPath = resolveEventStoreDbFile(projectStateDir(root))
  createSqliteEventStore(dbPath).close()
  const db = new Database(dbPath)
  try {
    db.exec(`pragma user_version = ${epoch}`)
  } finally {
    db.close()
  }
  return dbPath
}

/** What the system answers for a volume with no free byte. */
const FULL_DISK: fs.StatsFs = { type: 0, bsize: 1, frsize: 1, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0 }

async function runCapturing(argv: string[], projectRoot: string, options?: Parameters<typeof runMaintain>[2]): Promise<{ errors: string[]; exitCode: number }> {
  const { errors, exitCode } = await runPrinting(argv, projectRoot, options)
  return { errors, exitCode }
}

/** A run with the lines that it printed for the person. */
async function runPrinting(argv: string[], projectRoot: string, options?: Parameters<typeof runMaintain>[2]): Promise<{ errors: string[]; printed: string[]; exitCode: number }> {
  const originalError = console.error
  const originalLog = console.log
  const errors: string[] = []
  const printed: string[] = []
  console.error = (...values: unknown[]) => errors.push(values.map(String).join(" "))
  console.log = (...values: unknown[]) => printed.push(...values.map(String).join(" ").split("\n"))
  try {
    await runMaintain(argv, projectFolders(projectRoot), options)
    return { errors, printed, exitCode: Number(process.exitCode ?? 0) }
  } finally {
    console.error = originalError
    console.log = originalLog
    process.exitCode = 0
  }
}

afterEach(async () => {
  // runMaintain initializes the global log inside the project it was given;
  // release it before the temp project is removed.
  await Log.closeGlobal()
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("flywheel maintain project directory", () => {
  test("uses the canonical selected directory without rediscovering its parent repository", async () => {
    const root = repository()
    const real = join(root, "workspace")
    const link = join(root, "workspace-link")
    mkdirSync(real)
    symlinkSync(real, link)
    const { projectRoot } = selectStartupDirectories({ env: { FLYWHEEL_PROJECT_ROOT: link }, cwd: root })

    expect(await runCapturing(["--stats"], projectRoot)).toEqual({
      errors: [`No Flywheel SQLite event store found at ${resolveEventStoreDbFile(projectStateDir(real))}`],
      exitCode: 1,
    })
  })

  test("the command accepts no project directory argument of its own", async () => {
    const root = repository()
    const { errors, exitCode } = await runCapturing(["--base-dir", root], root)
    expect(exitCode).toBe(1)
    expect(errors).toEqual(["Unknown option: --base-dir\nRun 'flywheel events maintain --help' for usage."])
  })
})

describe("flywheel maintain and a live runtime", () => {
  interface HeldProject {
    readonly root: string
    readonly release: () => void
  }

  function storeWithRuntimeHold(): HeldProject {
    const root = repository()
    closedStore(root)
    // The shared hold a running project's runtime keeps on its generation.
    const flywheel = openExistingContainedDirectory(root, [".flywheel"])
    if (!flywheel) throw new Error("expected the .flywheel directory")
    const hold = registerSharedHolderIn(flywheel, "project-generation.lock")
    return { root, release: () => { releaseSharedHolderIn(flywheel, hold); flywheel.close() } }
  }

  test("allows stats but refuses vacuum until the runtime releases the project", async () => {
    // Deleting rows under a live runtime left its search and summary indexes
    // past facts that no longer exist, for good.
    const { root, release } = storeWithRuntimeHold()
    try {
      expect(await runCapturing(["--stats"], root)).toEqual({ errors: [], exitCode: 0 })
      const { errors, exitCode } = await runCapturing(["--vacuum", "--force"], root)
      expect(exitCode).toBe(1)
      expect(errors[0]).toContain("has this project open")
      expect(errors[0]).toContain("stays open while work runs in it, and for 20 minutes after its last tab closes")
      expect(errors[0]).toContain("Reclaim storage")
      // Kill cuts every running turn of the account for one project's store.
      expect(errors[0]).not.toContain("flywheel kill")
    } finally {
      release()
    }
    expect(await runCapturing(["--vacuum", "--force"], root)).toEqual({ errors: [], exitCode: 0 })
  })

  test("says to wait while another process maintains the store", async () => {
    const root = repository()
    closedStore(root)
    const flywheel = openExistingContainedDirectory(root, [".flywheel"])
    if (!flywheel) throw new Error("expected the .flywheel directory")
    const maintenance = acquireProjectStateGeneration(flywheel)
    try {
      using _wait = spyOn(Atomics, "wait").mockReturnValue("timed-out")
      expect(await runCapturing(["--build-request-index"], root)).toEqual({
        errors: [expect.stringMatching(/^Another Flywheel process is opening this project or maintaining its store\. Wait until it finishes, then try again\. \(.*pid \d+ holds it.*\)$/)],
        exitCode: 1,
      })
    } finally {
      maintenance.release()
    }
  })

  test("refuses a rebuild while a program without a lease holds the store's exclusive lock", async () => {
    const root = repository()
    using other = new Database(closedStore(root))
    other.exec("begin exclusive")

    expect(await runCapturing(["--vacuum", "--force"], root, { busyTimeoutMs: 1 })).toEqual({ errors: [expect.stringContaining("Another program has this project's store open")], exitCode: 1 })
  })

  test("a vacuum below its threshold copies nothing, so it asks for no space", async () => {
    const root = repository()
    closedStore(root)
    using _statfs = spyOn(fs, "statfsSync").mockReturnValue(FULL_DISK)

    expect(await runCapturing(["--vacuum"], root)).toEqual({ errors: [], exitCode: 0 })
  })

  test("a run that skips the rebuild ends with the store's size, as a run that rebuilds does", async () => {
    const root = repository()
    const dbPath = closedStore(root)
    const size = () => `${(statSync(dbPath).size / 1024).toFixed(1)} KiB`
    const initial = size()
    const unchanged = [`  before: ${initial} (0 B reclaimable)`, `  after: ${initial}`, "  reclaimed: 0 B"]

    // A new store has no free page, so only the forced run rebuilds it.
    expect((await runPrinting(["--full"], root)).printed.slice(-5)).toEqual(["Vacuum skipped: below-threshold; no rebuild needed", ...unchanged, "Request-id index: already present"])
    expect((await runPrinting(["--vacuum"], root)).printed).toEqual(["Vacuum skipped: below-threshold; no rebuild needed", ...unchanged])
    expect((await runPrinting(["--vacuum", "--force"], root)).printed).toEqual(["Vacuum:", `  before: ${initial} (0 B reclaimable)`, `  after: ${size()}`, "  reclaimed: 0 B"])
  })

  test.each([[["--prune-retired"]], [["--prune-superseded"]], [["--vacuum", "--force"]], [["--full"]]])("%j refuses a disk without room for one copy before it deletes a row", async (options) => {
    const root = repository()
    const dbPath = closedStore(root)
    const store = createSqliteEventStore(dbPath)
    store.append({ aggregateId: "session:s", sessionId: "s", type: "model.stream.started", version: 1, actor: "provider", timestamp: 1, payload: {} })
    store.close()
    const before = readFileSync(dbPath)
    using _statfs = spyOn(fs, "statfsSync").mockReturnValue(FULL_DISK)

    const { errors, exitCode } = await runCapturing(options, root)

    expect(exitCode).toBe(1)
    expect(errors).toEqual([expect.stringMatching(/^This command needs 256\.\d MiB free on the disk that holds .*, and 0 B is free\. Free 256\.\d MiB more, then run it again\. Nothing was changed\.$/)])
    expect(readFileSync(dbPath).equals(before)).toBe(true)
  })

  test.each(["--prune-retired", "--prune-superseded", "--vacuum", "--build-request-index", "--full"])("--dry-run with %s reports and changes nothing, also while a runtime has the project open", async (write) => {
    const { root, release } = storeWithRuntimeHold()
    try {
      const dbPath = resolveEventStoreDbFile(projectStateDir(root))
      const store = createSqliteEventStore(dbPath)
      store.append({ aggregateId: "session:s", sessionId: "s", type: "model.stream.started", version: 1, actor: "provider", timestamp: 1, payload: {} })
      store.close()
      const before = readFileSync(dbPath)

      const { errors, printed, exitCode } = await runPrinting(["--dry-run", write, "--force"], root)

      expect({ errors, exitCode }).toEqual({ errors: [], exitCode: 0 })
      expect(printed).toContain("  retired-family rows eligible for deletion: 1")
      expect(readFileSync(dbPath).equals(before)).toBe(true)
    } finally {
      release()
    }
  })

  test("full maintenance preserves unsupported and current queue history in the same workflow", async () => {
    const root = repository()
    const dbPath = closedStore(root)
    const workflow = { aggregateId: "workflow:example", sessionId: "example", actor: "flywheel" }
    const store = createSqliteEventStore(dbPath)
    let history
    try {
      history = store.appendBatch([
        { ...workflow, timestamp: 1, type: "queue.created", version: 2, payload: { queue: { steps: [] } } },
        { ...workflow, timestamp: 2, type: "queue.mutated", version: 2, payload: { mutation: { index: 0 } } },
        { ...workflow, timestamp: 3, type: "queue.created", version: 10, payload: { rows: { attempts: [], cursor: 0, status: "idle", mutationLog: [] } } },
      ])
    } finally {
      store.close()
    }

    expect(await runCapturing(["--full"], root)).toEqual({ errors: [], exitCode: 0 })
    const reopened = createSqliteEventStore(dbPath)
    try {
      expect(reopened.read({ aggregateId: workflow.aggregateId })).toEqual(history)
    } finally {
      reopened.close()
    }
  })

  test.each(["--stats", "--dry-run", "--full"])("%s refuses an earlier store before reading stats and hands the project back", async (option) => {
    const root = repository()
    const dbPath = resolveEventStoreDbFile(projectStateDir(root))
    mkdirSync(join(root, ".flywheel"))
    const source = join(root, "source.sqlite")
    const db = new Database(source)
    const members = ["", "-wal", "-shm"]
    try {
      db.exec("pragma user_version = 1; pragma journal_mode = wal; create table pending (id integer)")
      for (const suffix of members) copyFileSync(source + suffix, dbPath + suffix)
    } finally {
      db.close()
    }
    const snapshot = () => members.map((suffix) => readFileSync(dbPath + suffix))
    const before = snapshot()
    // The second run would wait for the gate if the first had kept it.
    for (const _run of [1, 2]) {
      const { errors, exitCode } = await runCapturing([option], root)
      expect(exitCode).toBe(1)
      expect(errors[0]).toContain("epoch 1")
      expect(errors[0]).toContain("Move the .flywheel folder of the project aside")
      expect(snapshot()).toEqual(before)
    }
  })

  test("builds the request-id index of a closed store once, and records the build", async () => {
    const root = repository()
    const dbPath = closedStore(root)
    const db = new Database(dbPath)
    try {
      db.exec("drop index event_request_idx")
    } finally {
      db.close()
    }
    const record = spyOn(DebugLog, "record")
    try {
      for (const _run of [1, 2]) {
        const { errors, exitCode } = await runCapturing(["--build-request-index"], root)
        expect(errors).toEqual([])
        expect(exitCode).toBe(0)
      }
      expect(record.mock.calls.filter(([input]) => input.type === "event_store.request_index.built")).toHaveLength(1)
    } finally {
      record.mockRestore()
    }
    const reopened = new Database(dbPath, { readonly: true })
    try {
      expect(hasRequestIndex(reopened)).toBe(true)
    } finally {
      reopened.close()
    }
  })
})
