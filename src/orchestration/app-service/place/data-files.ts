/** The file steps that a move and a join of project data share. */

import { Database } from "bun:sqlite"
import { closeSync, copyFileSync, cpSync, type Dirent, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import { errnoCode } from "../../../infra/platform/files/system-error.js"
import { applySqliteBusyTimeout, foldSqliteWal } from "../../../infra/platform/files/sqlite-durability.js"
import { isSharingRefusal, renameThroughSharing } from "../../../infra/platform/files/windows/windows-file-replacement.js"

/** How long a fold waits for a reader of the store, which holds it for one statement. */
const FOLD_WAIT_MS = 500

/** Makes what `path` holds survive a power cut. Windows flushes no directory. */
export function flush(path: string): void {
  const windows = process.platform === "win32"
  if (windows && statSync(path).isDirectory()) return
  const file = openSync(path, windows ? "r+" : "r")
  try {
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

/** Renames over a name that a scanner can hold for a moment on Windows. */
export const place = (from: string, to: string): void => { (process.platform === "win32" ? renameThroughSharing : renameSync)(from, to) }

/** Whether `path` is a folder itself. A link to one is not, because what it names can be anybody's. */
export const isFolder = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true

/** What the folder `path` holds. A link and an absent folder hold nothing. */
export const entriesOf = (path: string): readonly Dirent[] => isFolder(path) ? readdirSync(path, { withFileTypes: true }) : []

export function removeEmpty(path: string): void {
  if (isFolder(path) && readdirSync(path).length === 0) rmdirSync(path)
}

/** Whether Git tracks `path` or a file below it. Both are POSIX paths below one data folder. */
export const holdsTracked = (path: string, tracked: ReadonlySet<string>): boolean => tracked.has(path) || [...tracked].some((file) => file.startsWith(`${path}/`))

/** Folds the log of the store at `file` into it, so that the store is one file.
 *  Answers why it could not, such as a process that has the store open. */
export function foldStore(file: string): Error | undefined {
  const db = new Database(file, { readwrite: true, create: false })
  try {
    applySqliteBusyTimeout(db, FOLD_WAIT_MS)
    return foldSqliteWal(db)
  } finally {
    db.close()
  }
}

/** Names what a program holds on Windows among `names`, which no rename could
 *  bring. A folder with an open file refuses every rename, also one to its own
 *  name, and other systems refuse none. */
export function heldOnWindows(folder: string, names: readonly string[]): string | undefined {
  if (process.platform !== "win32") return undefined
  return names.find((name) => {
    try {
      renameThroughSharing(join(folder, name), join(folder, name))
      return false
    } catch (error) {
      if (isSharingRefusal(error)) return true
      throw error
    }
  })
}

/** Brings the entry at the POSIX path `path` of the folder `from` into `to`, by
 *  rename. A folder that both places have, and one with a file that Git tracks,
 *  goes one entry at a time. A tracked file stays, and `to` gets a copy. What
 *  `to` has already stays there, and so does a log file that a program holds. */
export function bring(from: string, to: string, path: string, tracked: ReadonlySet<string>): void {
  const source = join(from, path)
  const target = join(to, path)
  const what = lstatSync(source, { throwIfNoEntry: false })
  if (what === undefined) return
  const there = lstatSync(target, { throwIfNoEntry: false })
  if (tracked.has(path)) {
    if (there === undefined && what.isFile()) copyFileSync(source, target)
    return
  }
  if (what.isDirectory() && (there?.isDirectory() === true || holdsTracked(path, tracked))) {
    bringEach(from, to, path, tracked)
    return
  }
  if (there !== undefined) return
  if (what.isSymbolicLink()) {
    // A relative link names its target from the place that it is in.
    symlinkSync(resolve(dirname(source), readlinkSync(source)), target)
    rmSync(source)
    return
  }
  try {
    place(source, target)
  } catch (error) {
    if (!isSharingRefusal(error) || process.platform !== "win32") throw error
    // Each process keeps its log file open. The next open must not wait for all of them.
    if (path === "log") bringEach(from, to, path, tracked)
    else if (!path.startsWith("log/")) throw error
  }
}

function bringEach(from: string, to: string, path: string, tracked: ReadonlySet<string>): void {
  const target = join(to, path)
  mkdirSync(target, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(join(from, path))) bring(from, to, `${path}/${name}`, tracked)
  removeEmpty(join(from, path))
  removeEmpty(target)
}

/** Brings a folder of session files, also from another disk, and leaves it where `target` exists. With `stays`,
 *  because Git tracks files in it, `target` gets a copy. */
export function bringFolder(source: string, target: string, { stays = false }: { readonly stays?: boolean } = {}): void {
  if (existsSync(target)) return
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  if (!stays) {
    try {
      place(source, target)
      return
    } catch (error) {
      if (errnoCode(error) !== "EXDEV") throw error
    }
  }
  const part = `${target}.part`
  rmSync(part, { recursive: true, force: true })
  cpSync(source, part, { recursive: true, verbatimSymlinks: true })
  place(part, target)
  if (!stays) rmSync(source, { recursive: true, force: true })
}
