import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { basename, join } from "node:path"

import { Log } from "../../../../src/infra/diagnostics/log.js"
import { openContainedDirectory } from "../../../../src/infra/platform/files/descriptor-directory.js"
import { acquireProjectStateGeneration } from "../../../../src/orchestration/workspace-state/project-state-lease.js"
import { refreshStoreFiles } from "../../../../src/orchestration/workspace-state/store-files.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { POSIX_FILE_MODES } from "../../../helpers/posix-modes.js"

const temporaryDirectory = temporaryDirectories()
const LOG = "flywheel.sqlite-wal"
const info = spyOn(Log.create({ service: "store-files" }), "info").mockImplementation(() => {})
afterEach(() => { info.mockClear() })

/** A held directory whose `flywheel.sqlite-wal` another system deleted, as a
 *  container's file share shows it: the name still answers, the list of the
 *  folder lacks it, and a rename answers that it is absent. The kernel drops
 *  the name at rename number `drops`. */
function directoryWithDeletedLog(drops: number) {
  const path = temporaryDirectory("store-files-")
  const log = join(path, LOG)
  for (const name of ["flywheel.sqlite", LOG]) fs.writeFileSync(join(path, name), "")
  const directory = openContainedDirectory(path, [])
  spyOn(directory, "entryNames").mockImplementation(() => fs.readdirSync(path).filter((name) => name !== LOG))
  const renameSync = fs.renameSync
  let renames = 0
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (basename(String(from)) !== LOG) return renameSync(from, to)
    renames += 1
    if (renames >= drops) fs.rmSync(log, { force: true })
    throw Object.assign(new Error("no such file"), { code: "ENOENT" })
  })
  return { path, directory, log, [Symbol.dispose]: () => { rename.mockRestore() } }
}

describe("store files that a container's file share still shows as they were", () => {
  test.each([1, 3])("a deleted file that still answers is renamed until the kernel drops its name, at rename %i, and the wait is recorded once", (drops) => {
    using held = directoryWithDeletedLog(drops)
    try {
      refreshStoreFiles(held.directory, { boundMs: 5_000, pauseMs: 1 })
      expect(fs.existsSync(held.log)).toBe(false)
      expect(info.mock.calls).toEqual([[expect.any(String), { names: [LOG], present: [], waitedMs: expect.any(Number), settled: true }]])
    } finally {
      held.directory.close()
    }
  })

  // A write-ahead log can hold committed chats, so a list that is wrong must cost none of them.
  test("a file that exists and that the list lacks keeps its name and its bytes, and ends the wait at once", () => {
    const path = temporaryDirectory("store-files-present-")
    fs.writeFileSync(join(path, "flywheel.sqlite"), "store")
    fs.writeFileSync(join(path, LOG), "committed")
    const directory = openContainedDirectory(path, [])
    spyOn(directory, "entryNames").mockImplementation(() => fs.readdirSync(path).filter((name) => name !== LOG))
    try {
      refreshStoreFiles(directory, { boundMs: 200, pauseMs: 1 })
      expect(fs.readFileSync(join(path, LOG), "utf8")).toBe("committed")
      expect(fs.readdirSync(path).sort()).toEqual(["flywheel.sqlite", LOG])
      expect(info.mock.calls).toEqual([[expect.any(String), { names: [LOG], present: [LOG], waitedMs: expect.any(Number), settled: true }]])
    } finally {
      directory.close()
    }
  })

  test("the wait ends at its bound, and the open goes on", () => {
    using held = directoryWithDeletedLog(Number.POSITIVE_INFINITY)
    try {
      refreshStoreFiles(held.directory, { boundMs: 5, pauseMs: 1 })
      expect(fs.existsSync(held.log)).toBe(true)
      expect(info.mock.calls).toEqual([[expect.any(String), expect.objectContaining({ present: [], settled: false })]])
    } finally {
      held.directory.close()
    }
  })

  test.skipIf(!POSIX_FILE_MODES)("a present file is asked for again by a mode change that changes nothing, and a link is left alone", () => {
    const path = temporaryDirectory("store-files-mode-")
    const store = join(path, "flywheel.sqlite")
    const target = join(path, "target")
    fs.writeFileSync(store, "")
    fs.writeFileSync(target, "")
    fs.chmodSync(store, 0o640)
    fs.symlinkSync(target, join(path, "session-summary.sqlite"))
    const directory = openContainedDirectory(path, [])
    using chmod = spyOn(fs, "chmodSync")
    try {
      refreshStoreFiles(directory)
      expect(chmod.mock.calls).toEqual([[join(fs.realpathSync(path), "flywheel.sqlite"), 0o640]])
      expect(fs.statSync(store).mode & 0o777).toBe(0o640)
      expect(info).not.toHaveBeenCalled()
    } finally {
      directory.close()
    }
  })

  // Only a container reads a project through such a share.
  test.skipIf(process.platform !== "linux")("the first owner of a generation waits for them, and an owner beside a live one does not", () => {
    using held = directoryWithDeletedLog(2)
    const { path, directory, log } = held
    const first = acquireProjectStateGeneration(directory).downgrade()
    try {
      expect(fs.existsSync(log)).toBe(false)
      fs.writeFileSync(log, "")
      const second = openContainedDirectory(path, [])
      using chmod = spyOn(fs, "chmodSync")
      acquireProjectStateGeneration(second).release()
      expect(chmod).not.toHaveBeenCalled()
    } finally {
      first.release()
    }
  })
})
