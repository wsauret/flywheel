import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"

import { Log } from "../../infra/diagnostics/log.js"
import type { ContainedDirectory } from "../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"

const log = Log.create({ service: "store-files" })

export const EVENT_STORE_MEMBER = "flywheel.sqlite"

export const withSideFiles = (name: string): readonly string[] => [name, `${name}-wal`, `${name}-shm`]

/** Primary state and every rebuildable database belong to one source generation. */
export const DATABASE_MEMBERS = [EVENT_STORE_MEMBER, "session-summary.sqlite", "conversation-search.sqlite", "projection-folds.sqlite"].flatMap(withSideFiles)

/** Makes the database files of the held `.flywheel` directory read as they are
 *  now, before SQLite opens one of them.
 *
 *  A container reads a project of its host through a file share, and the share
 *  of Docker Desktop shows a file that the container looked at before as it
 *  was then: a deleted file still answers, for many seconds when the host is
 *  busy, and a file that grew kept its old size for up to 20. The list of the
 *  folder was right at once. So right after the host closed the project, SQLite
 *  opened a write-ahead log that was gone, or read the store at its old size,
 *  and the open failed.
 *
 *  - A name that still answers and that the list lacks is renamed. The share
 *    answers that the file is absent, and that answer makes the kernel drop the
 *    name, which a stat, a mode change, or an open does not. It is a rename and
 *    not an unlink, because the list can be wrong and a write-ahead log can
 *    hold committed data: a file that exists gets its name back at once and
 *    counts as present. A failure to give it back fails the open.
 *  - A kernel that keeps the name is waited for, for at most `boundMs` over all
 *    names. The open then goes on as it is.
 *  - A present file gets the mode that it has. This call makes the kernel ask
 *    the share for the size again, which a stat, an fsync, or a list does not.
 *    It goes by path, because closing a descriptor of a database drops the
 *    locks that SQLite holds on it in this process.
 *
 *  Blocks the thread while it waits. The caller holds the generation gate and
 *  knows that no other owner has the store open. */
export function refreshStoreFiles(
  flywheel: Pick<ContainedDirectory, "canonicalPath" | "entryNames">,
  { boundMs = 10_000, pauseMs = 20 }: { readonly boundMs?: number; readonly pauseMs?: number } = {},
): void {
  const root = flywheel.canonicalPath()
  const statOf = (name: string) => fs.lstatSync(join(root, name), { throwIfNoEntry: false })
  const present = new Set<string>()
  const gone = (): readonly string[] => {
    const answering = DATABASE_MEMBERS.filter((name) => !present.has(name) && statOf(name) !== undefined)
    const listed = new Set(flywheel.entryNames())
    return answering.filter((name) => !listed.has(name))
  }
  const startedAt = performance.now()
  const names = gone()
  let left = names
  while (left.length > 0) {
    for (const name of left) if (existsByRename(join(root, name))) present.add(name)
    left = gone()
    if (left.length === 0 || performance.now() - startedAt >= boundMs) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs)
  }
  if (names.length > 0) {
    log.info("asked the file share again for database files that its list of the folder lacked", { names, present: [...present], waitedMs: Math.round(performance.now() - startedAt), settled: left.length === 0 })
  }
  for (const name of DATABASE_MEMBERS) {
    const stats = statOf(name)
    if (!stats?.isFile()) continue
    try {
      fs.chmodSync(join(root, name), stats.mode & 0o7777)
    } catch {
      // boundary: a file of another user, or one that went meanwhile, is for the open that follows to judge
    }
  }
}

/** Whether `file` exists, by a rename that is taken back at once. The name
 *  beside it is a new one each time, so the rename never replaces a file. */
function existsByRename(file: string): boolean {
  const aside = `${file}.${randomUUID()}`
  try {
    fs.renameSync(file, aside)
  } catch {
    // boundary: absent is the expected answer, and a share that refuses the rename proves nothing, so the caller looks again
    return false
  }
  fs.renameSync(aside, file)
  return true
}
