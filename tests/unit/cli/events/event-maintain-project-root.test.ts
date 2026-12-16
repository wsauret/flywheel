import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { selectStartupDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import { DebugLog } from "../../../../src/infra/diagnostics/debug-log.js"
import { hasRequestIndex } from "../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { runMaintain } from "../../../../src/cli/events/event-maintain.js"
import { openExistingContainedDirectory } from "../../../../src/infra/platform/files/descriptor-directory.js"
import { registerSharedHolderIn, releaseSharedHolderIn } from "../../../../src/infra/process/locks/ownership-file-lock.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"

const created: string[] = []

function repository(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "flywheel-maintain-")))
  created.push(dir)
  mkdirSync(join(dir, ".git"), { recursive: true })
  return dir
}

async function runCapturing(argv: string[], projectRoot: string): Promise<{ errors: string[]; exitCode: number }> {
  const originalError = console.error
  const originalLog = console.log
  const errors: string[] = []
  console.error = (...values: unknown[]) => errors.push(values.map(String).join(" "))
  console.log = () => {}
  try {
    await runMaintain(argv, projectRoot)
    return { errors, exitCode: Number(process.exitCode ?? 0) }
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
      errors: [`No Flywheel SQLite event store found at ${resolveEventStoreDbFile(real)}`],
      exitCode: 1,
    })
  })

  test("the command accepts no project directory argument of its own", async () => {
    const root = repository()
    const { errors, exitCode } = await runCapturing(["--base-dir", root], root)
    expect(exitCode).toBe(1)
    expect(errors[0]).toBe("Unknown option: --base-dir")
  })
})

describe("flywheel maintain and a live runtime", () => {
  interface HeldProject {
    readonly root: string
    readonly release: () => void
  }

  function storeWithRuntimeHold(): HeldProject {
    const root = repository()
    const store = createSqliteEventStore(resolveEventStoreDbFile(root))
    store.close()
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
    } finally {
      release()
    }
    expect(await runCapturing(["--vacuum", "--force"], root)).toEqual({ errors: [], exitCode: 0 })
  })

  test("builds the request-id index of a closed store once, and records the build", async () => {
    const root = repository()
    const dbPath = resolveEventStoreDbFile(root)
    createSqliteEventStore(dbPath).close()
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
