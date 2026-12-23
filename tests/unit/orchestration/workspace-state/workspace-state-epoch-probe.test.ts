/** The generation epoch probe's openability contract.
 *
 *  Startup classifies a workspace by reading the store's user_version. That
 *  probe must classify every store SQLite can recover, because a refusal
 *  makes the runtime worker respawn against the same refusal forever. */

import { afterEach, describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { WORKSPACE_STATE_EPOCH } from "../../../../src/orchestration/workspace-state/workspace-state-generation.js"
import { testDirectories } from "../../../helpers/directories.js"
import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"

const tmpRoot = path.join(os.tmpdir(), `flywheel-epoch-probe-${process.pid}-${Date.now()}`)

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function makeWorkspace(): ProjectDirectories {
  const dir = path.join(tmpRoot, crypto.randomUUID())
  fs.mkdirSync(dir, { recursive: true })
  return testDirectories(dir)
}

function prepareAndRelease(directories: ProjectDirectories): void {
  prepareWorkspaceState(directories).generation.release()
}

function readEpoch(dbFile: string): number {
  const db = new Database(dbFile, { readonly: true })
  try {
    const row = db.query<{ user_version?: unknown }, []>("PRAGMA user_version").get()
    return typeof row?.user_version === "number" ? row.user_version : 0
  } finally {
    db.close()
  }
}

describe("the generation epoch probe", () => {
  it.each([false, true])("classifies a tool content table whose current column exists only in WAL: %s", (current) => {
    const directories = makeWorkspace()
    const dbFile = resolveEventStoreDbFile(directories.projectRoot)
    fs.mkdirSync(path.dirname(dbFile))
    const source = path.join(directories.projectRoot, "source.sqlite")
    const db = new Database(source)
    try {
      db.exec(`pragma user_version = ${WORKSPACE_STATE_EPOCH}; pragma journal_mode = wal`)
      db.exec("create table tool_content(session_id text, sha256 text, content text, bytes integer, primary key(session_id, sha256))")
      if (current) db.exec("alter table tool_content add column session_content_node integer not null default 0")
      for (const suffix of ["", "-wal", "-shm"]) fs.copyFileSync(source + suffix, dbFile + suffix)
    } finally {
      db.close()
    }
    if (current) {
      expect(() => prepareAndRelease(directories)).not.toThrow()
    } else {
      const before = fs.readFileSync(`${dbFile}-shm`)
      expect(() => prepareAndRelease(directories)).toThrow("Move the .flywheel folder")
      expect(fs.readFileSync(`${dbFile}-shm`)).toEqual(before)
    }
  })

  it("classifies a WAL store whose stale shm blocks a readonly open instead of refusing the workspace", () => {
    const directories = makeWorkspace()
    prepareAndRelease(directories)
    const dbFile = resolveEventStoreDbFile(directories.projectRoot)

    // Rebuild the state a crash or copy leaves: a WAL-flagged main file with
    // a stale -shm and no -wal. SQLite then refuses a readonly open with
    // SQLITE_CANTOPEN because WAL-index recovery must write the sidecars.
    const db = new Database(dbFile)
    try {
      db.exec("PRAGMA journal_mode = WAL")
      db.exec("CREATE TABLE probe (id integer primary key)")
    } finally {
      db.close()
    }
    fs.rmSync(`${dbFile}-wal`, { force: true })
    fs.writeFileSync(`${dbFile}-shm`, Buffer.alloc(32768))

    // Precondition where the platform's SQLite enforces it: the readonly
    // probe cannot open this state (SQLITE_CANTOPEN, WAL-index recovery must
    // write the sidecars). Some builds recover the sidecars even readonly;
    // there the fallback fixture does not exist and only classification is
    // assertable.
    try {
      readEpoch(dbFile)
    } catch (err) {
      expect(String(err)).toContain("unable to open database file")
    }

    // Admission reads the main file without opening stale sidecars. The
    // first write-capable open of the admitted store can then recover them.
    expect(() => prepareAndRelease(directories)).not.toThrow()
    expect(readEpoch(dbFile)).toBe(WORKSPACE_STATE_EPOCH)
  })
})
