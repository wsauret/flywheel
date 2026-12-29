/** The one owner of which project a folder is (ARCH-DIRECTORIES-004). Each
 *  project has one entry below the account data root,
 *  `<userDataRoot>/projects/<name>/`. The entry's name never changes, so it is
 *  the project's identity for every owner that keeps a reference to a project.
 *
 *  An entry names its project in `project.json`. These records are the one
 *  list of the projects of this machine. A record holds where the project's
 *  folder was opened last and what recognizes that folder at another path.
 *  They decide which project a folder is, in this order:
 *  1. The folder itself is known: it is that project, wherever it is now.
 *  2. The path is known, and the folder that stood there is gone: the same
 *     project when both folders are the same place of the same repository.
 *  3. Otherwise it is a new project. A copy, a linked worktree, and a second
 *     clone are new folders, and so new projects.
 *  A person can say otherwise: `earlierProject` names the project that a new
 *  folder can be, and `placeProject` gives a project another folder.
 *
 *  The name of a new entry comes from the path alone, and one rename puts the
 *  entry in place with its record inside. So two processes that open a new
 *  project at once end with one entry, without a lock. */

import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import { isDeepStrictEqual } from "node:util"

import { errorMessage } from "../diagnostics/error-message.js"
import { Log } from "../diagnostics/log.js"
import { containingGitEntry, isLinkedWorktree, readGitMetadata, readGitOrigin } from "../platform/git-metadata.js"
import { claimProjectWebPort } from "../platform/files/paths.js"
import { ensurePrivateRootDirectory } from "../platform/files/private-path.js"
import { applySqliteBusyTimeout } from "../platform/files/sqlite-durability.js"
import { PROJECTS_DIR } from "../platform/files/project-state-directory.js"
import { errnoCode } from "../platform/files/system-error.js"
import { removeThroughSharing, renameThroughSharing, systemSharingRetry } from "../platform/files/windows/windows-file-replacement.js"
import { decodeStay, type ProjectStay } from "./project-stay.js"
import { isProjectColorSlot } from "./project-color.js"

const log = Log.create({ service: "project-records" })

declare const projectId: unique symbol

/** The name of a project's entry. The type is distinct from a path, so the
 *  compiler refuses a project root in its place. */
export type ProjectId = string & { readonly [projectId]: true }

/** What recognizes a folder at every path. The device is no part of it,
 *  because it changes when a disk is attached again. */
interface FolderIdentity {
  /** The number and the birth time that the file system gave the folder, as
   *  decimal text: an NTFS number does not fit a JavaScript integer. */
  readonly number: string
  readonly birth: string
}

interface ProjectFolder extends FolderIdentity {
  /** Names the repository that the folder was cloned from and the folder's
   *  place in the checkout, as a hash, because an origin can hold a password.
   *  Absent without an origin. */
  readonly origin?: string
  /** A linked Git worktree, which is made for one branch and removed with it. */
  readonly linked?: true
}

/** What the project's addresses follow from, so that a bookmark and a phone
 *  entry stay valid when the folder gets another path. */
interface ProjectAddress {
  /** The text that names the project's browser key file and its phone entry:
   *  the first path of the project, as every release up to v0.1.7 used the
   *  path, or the entry's name when another project has that path here. */
  readonly name: string
  /** The loopback port of the project's page, which no other record has. */
  readonly port: number
}

export interface ProjectRecord {
  readonly version: 1
  /** The canonical path where the project's folder was opened last. */
  readonly root: string
  readonly folder: ProjectFolder
  /** Another project has the folder at `root` now. The path finds this one no
   *  more, and its own folder still does. */
  readonly displaced?: true
  /** The name that lists show. */
  readonly label: string
  /** The shared list before project-lists was published. Compatibility: last written by v0.1.7. */
  readonly lastAttachedAt?: number
  /** The preset assigned on first registration or chosen by the person. */
  readonly colorSlot?: number
  readonly forgottenAt?: number
  /** The random id of the project in the list of releases up to v0.1.7,
   *  present once this release took over what that list says. */
  readonly formerId?: string
  /** Whether Git tracks the store in the project's folder, for the one file
   *  that `fileIdentity` names. A store that a repository brings is never read.
   *  `provisional` says that Git changed the files of the project then: the
   *  checkout did not bring this file, and Git can still come to track it. */
  readonly checkedStore?: { readonly file: string; readonly tracked: boolean; readonly provisional?: true }
  readonly address: ProjectAddress
  /** Why the last open left the data where it was. Absent once an open found nothing to do. */
  readonly stay?: ProjectStay
  /** The entries of the projects that a person said this folder is not. */
  readonly notProjects?: readonly string[]
}

export interface RecordedProject extends ProjectRecord {
  readonly id: ProjectId
}

const RECORD_FILE = "project.json"

/** The directory that holds the entry of each project. */
export const projectsDir = (userDataRoot: string): string => join(userDataRoot, PROJECTS_DIR)

/** Says beside the entries that no earlier release used this account for a
 *  project before its first entry was made. */
const STARTED_NEW_FILE = ".started-new"

/** Whether the account's first project was one of a release with entries. Such
 *  an account starts its new projects in their entries until a person chooses. */
export const startedNew = (userDataRoot: string): boolean => existsSync(join(projectsDir(userDataRoot), STARTED_NEW_FILE))

/** Every release up to v0.1.7 makes a file of this name when it runs a
 *  project, and an account without a project has none. This release makes it
 *  only after the directory of the entries is there, or it signs the file
 *  (`signNewAccount`). */
const RAN_A_PROJECT = /^availability-authority-v\d+\.sqlite$/

/** The SQLite application id of a file that `signNewAccount` made, which is "FLYW" in ASCII. */
const SIGNATURE = 0x464c5957
/** Where the header of a SQLite file holds that id, as a big-endian number. */
const SIGNATURE_OFFSET = 68

/** Says in the account's quota file that no earlier release made it, for a run
 *  that makes no entry (PI-AGENT-210). A file with content stays as it is. Its
 *  owner fills the signed file later, as any file without a table. */
export function signNewAccount(userDataRoot: string, quotaFile: string): void {
  if ((statSync(quotaFile, { throwIfNoEntry: false })?.size ?? 0) > 0) return
  ensurePrivateRootDirectory(userDataRoot)
  using db = new Database(quotaFile, { create: true })
  applySqliteBusyTimeout(db, 5_000)
  db.transaction(() => {
    // Another process can have made its tables since the look at the size.
    if (db.query("select 1 from sqlite_schema").get() === null) db.exec(`pragma application_id = ${SIGNATURE}`)
  }).immediate()
}

/** Reads the header alone, because every start of a new account asks. */
function isSigned(quotaFile: string): boolean {
  const file = openSync(quotaFile, "r")
  try {
    const id = Buffer.alloc(4)
    return readSync(file, id, 0, id.length, SIGNATURE_OFFSET) === id.length && id.readUInt32BE() === SIGNATURE
  } finally {
    closeSync(file)
  }
}

/** Makes the directory of the entries where it is absent. One rename puts it
 *  in place with the answer to `startedNew` inside, so no process sees the
 *  directory without the answer. */
export function ensureProjectsDir(userDataRoot: string): void {
  const directory = projectsDir(userDataRoot)
  if (!existsSync(directory)) {
    ensurePrivateRootDirectory(userDataRoot)
    const pending = join(userDataRoot, `.${PROJECTS_DIR}~${randomUUID()}`)
    try {
      mkdirSync(pending, { mode: 0o700 })
      if (!readdirSync(userDataRoot).some((name) => RAN_A_PROJECT.test(name) && !isSigned(join(userDataRoot, name)))) writeFileSync(join(pending, STARTED_NEW_FILE), "", { mode: 0o600 })
      renameThroughSharing(pending, directory)
    } catch (error) {
      // Another process can have made it at the same time.
      if (!existsSync(directory)) throw error
    } finally {
      removeThroughSharing(pending)
    }
  }
  ensurePrivateRootDirectory(directory)
}

const recordFile = (userDataRoot: string, id: string): string => join(projectsDir(userDataRoot), id, RECORD_FILE)

/** Holds the entry's name of each record that a process wrote, one in a line, so
 *  that another process learns which record changed without a look at the others.
 *  It is no history: a write that finds it longer than `CHANGES_LIMIT` empties it. */
const CHANGES_FILE = ".changes"
const CHANGES_LIMIT = 64 * 1024

const changesFile = (userDataRoot: string): string => join(projectsDir(userDataRoot), CHANGES_FILE)

/** Answers which records any process wrote since the last call, or since this
 *  one. A call with no change since costs one `stat`, and a call after a change
 *  reads the names that were added and no record. When the names were emptied
 *  since, it answers every entry. It makes no synchronous file call otherwise,
 *  because an owner repeats it for its whole life. */
export function recordChanges(userDataRoot: string): () => Promise<readonly ProjectId[]> {
  const file = changesFile(userDataRoot)
  let read = statSync(file, { throwIfNoEntry: false })?.size ?? 0
  return async () => {
    const size = await stat(file).then((stats) => stats.size, (error: unknown) => {
      if (errnoCode(error) === "ENOENT") return 0
      throw error
    })
    const from = read
    if (size === from) return []
    const added = size > from ? await Bun.file(file).slice(from, size).text() : undefined
    read = size
    return added === undefined ? entryNames(userDataRoot) : [...new Set(added.split("\n").filter((name) => name !== ""))].map(entryName)
  }
}

/** An id that crossed a process boundary as text. It names a project only
 *  when `recordedProject` finds its record. */
export function entryName(text: string): ProjectId {
  // SAFETY: the brand is a compile-time marker with no runtime value, and this function is the one place that makes a project id.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: this module alone makes the branded id
  return text as ProjectId
}

/** The folder at `root` is no folder that a project can have. */
export class ProjectFolderGoneError extends Error {
  override readonly name = "ProjectFolderGoneError"
  constructor(root: string) {
    super(`The project folder does not exist: ${root}. If it has another place or name now, open Flywheel there.`)
  }
}

/** Reads each record once and reports unreadable entries separately from absent ones. */
export function recordedProjects(userDataRoot: string, onUnreadable?: (id: ProjectId) => void): readonly RecordedProject[] {
  return scanEntries(userDataRoot, (id) => readEntry(userDataRoot, id), onUnreadable)
}

function scanEntries(root: string, read: (id: ProjectId) => EntryRead, onUnreadable?: (id: ProjectId) => void): readonly RecordedProject[] {
  return entryNames(root).flatMap((id) => {
    const entry = read(id)
    if (entry.kind === "unreadable") onUnreadable?.(id)
    return entry.kind === "recorded" ? [entry.project] : []
  })
}

/** The project of the entry `id`, or undefined for an entry that is absent or
 *  that this release cannot read, which it says in the log. */
export function recordedProject(userDataRoot: string, id: ProjectId): RecordedProject | undefined {
  const read = readEntry(userDataRoot, id)
  return read.kind === "recorded" ? read.project : undefined
}

/** Answers which project a folder is. All calls together read each record at most once. */
export interface ProjectLookup {
  /** Which project the folder at the canonical `root` is, or undefined for one
   *  that has no entry. A project that is where it was opened first costs the
   *  records of the entries that `root` named, which is one unless another
   *  project had the path before. One that the index of the folders names at
   *  another path costs its own record besides these. */
  projectAt(root: string): RecordedProject | undefined
  /** Whether the folder at the canonical `root` is a project, as the entries
   *  that `root` named say, or the one that the index of the folders names.
   *  Reads no other record, so a file system without birth times, where the
   *  index has no folder, can leave a renamed folder unknown here. */
  isKnown(root: string): boolean
  /** Every project that has an entry. */
  all(): readonly RecordedProject[]
}

export function projectLookup(userDataRoot: string): ProjectLookup {
  const reads = new Map<ProjectId, EntryRead>()
  const read = (id: ProjectId): EntryRead => {
    const entry = reads.get(id) ?? readEntry(userDataRoot, id)
    reads.set(id, entry)
    return entry
  }
  // Reads the next entry only when the one before was not the answer.
  function* namedBy(root: string): Generator<RecordedProject, undefined> {
    for (let attempt = 0; ; attempt += 1) {
      const entry = read(directoryName(root, attempt))
      if (entry.kind === "absent") return undefined
      if (entry.kind === "recorded") yield entry.project
    }
  }
  const indexedAt = (root: string, identity: FolderIdentity): RecordedProject | undefined => {
    const id = indexedProject(userDataRoot, identity)
    const entry = id && read(id)
    return entry?.kind === "recorded" && isOwnFolder(entry.project, root, identity) ? entry.project : undefined
  }
  let known: readonly RecordedProject[] | undefined
  const all = (): readonly RecordedProject[] => {
    known ??= scanEntries(userDataRoot, read)
    return known
  }
  return {
    all,
    projectAt(root) {
      const identity = identityAt(root)
      if (identity === undefined) return undefined
      const own = (project: RecordedProject): boolean => isOwnFolder(project, root, identity)
      return namedBy(root).find(own) ?? indexedAt(root, identity) ?? all().find(own) ?? all().find((project) => continuesAt(project, root))
    },
    isKnown(root) {
      const identity = identityAt(root)
      if (identity === undefined) return false
      return namedBy(root).some((project) => isOwnFolder(project, root, identity) || continuesAt(project, root)) || indexedAt(root, identity) !== undefined
    },
  }
}

/** Which project the folder at the canonical `root` is (`ProjectLookup.projectAt`). Reads only. */
export function projectOfFolder(userDataRoot: string, root: string): RecordedProject | undefined {
  return projectLookup(userDataRoot).projectAt(root)
}

/** The project that the folder at the canonical `root` is, with an entry that
 *  names this folder: the first process that opens a project makes its entry,
 *  and one that finds the folder at another path records the new path. Throws
 *  `ProjectFolderGoneError` where no folder is, and creates nothing then.
 *  `projects` is a lookup that the caller made just before, and is not to be
 *  used after: its records are then those from before this open. */
export function openProject(userDataRoot: string, root: string, projects: ProjectLookup = projectLookup(userDataRoot)): RecordedProject {
  const identity = identityAt(root)
  if (identity === undefined) throw new ProjectFolderGoneError(root)
  const project = projects.projectAt(root)
  const folder: ProjectFolder = { ...identity, ...checkoutAt(root) }
  const joins = project === undefined ? leftProjects(userDataRoot).find((left) => left.root === root && left.into !== undefined)?.into : undefined
  if (joins !== undefined) return placeProject(userDataRoot, entryName(joins), root)
  if (project === undefined) {
    const created = createEntry(userDataRoot, root, folder, projects.all())
    log.info("a project has an entry", { projectId: created.id, projectRoot: root })
    displace(userDataRoot, created, projects.all())
    return created
  }
  // Two paths can name one folder, such as a bind mount. The project then
  // stays at the first one, so that two terminals never move it back and forth.
  const place = isOwnFolder(project, project.root, identityAt(project.root)) ? project.root : root
  if (!project.displaced && project.root === place && isDeepStrictEqual(folder, project.folder)) return project
  const next = moveRecord(userDataRoot, project.id, place, folder)
  if (project.root !== place) log.info("a project's folder is at another path now", { projectId: project.id, from: project.root, projectRoot: place })
  if (project.root !== place || project.displaced) displace(userDataRoot, next, projects.all())
  return next
}

/** Makes the folder at the canonical `root` the folder of the project `id`,
 *  because a person said so. Another project that has the folder loses its
 *  path, so its own entry must leave first when it is to end. Throws
 *  `ProjectFolderGoneError` where no folder is. */
export function placeProject(userDataRoot: string, id: ProjectId, root: string): RecordedProject {
  const project = recordedProject(userDataRoot, id)
  const identity = identityAt(root)
  if (project === undefined) throw new Error(`No project has the entry ${id}`)
  if (identity === undefined) throw new ProjectFolderGoneError(root)
  const placed = moveRecord(userDataRoot, id, root, { ...identity, ...checkoutAt(root) })
  displace(userDataRoot, placed, recordedProjects(userDataRoot))
  log.info("a person gave a project its folder", { projectId: id, from: project.root, projectRoot: root })
  return placed
}

/** The one project that the folder of the new `project` can be, or undefined
 *  when none or several can. Its own folder is gone, and it was at the same path
 *  with another repository, or else it is the same place of the same
 *  repository, or without a repository it had the same name. A linked worktree
 *  is a folder of its own, and so is one that a person said is another project. */
export function earlierProject(project: RecordedProject, others: readonly RecordedProject[]): RecordedProject | undefined {
  if (project.folder.linked === true) return undefined
  const lost = others.filter((other) => other.id !== project.id && project.notProjects?.includes(other.id) !== true
    && (other.root === project.root || isAlike(other, project)) && locateProject(other, others) === undefined)
  const here = lost.filter((other) => other.root === project.root)
  const [only, ...more] = here.length > 0 ? here : lost
  return more.length === 0 ? only : undefined
}

const isAlike = (other: RecordedProject, project: RecordedProject): boolean => project.folder.origin === undefined
  ? other.folder.origin === undefined && basename(other.root) === basename(project.root)
  : other.folder.origin === project.folder.origin

/** Says in an entry that leaves what is owed to the folder that its project
 *  had. It is written before the entry leaves, and it means nothing before. */
const LEAVE_FILE = "leave.json"
const LEFT_PREFIX = ".left~"

export interface LeaveNote {
  /** The folder of the project, or where it was when it is gone. */
  readonly root: string
  /** The data folder in the project's own folder that leaves with it, and then the store file in it, each as
   *  `fileIdentity` names it, with `/` between them. A folder without a store file has one name. Absent when
   *  the project's folder keeps what it holds. */
  readonly store?: string
  /** The project that gets the chats and the folder. Absent when the data is deleted. */
  readonly into?: string
}

/** A project whose entry left the entries and whose data was not all brought or deleted yet. */
export interface LeftProject extends LeaveNote {
  /** Names the folder of the former entry, beside the entries. */
  readonly name: string
}

/** Takes the project `id` out of the entries by one rename of its whole
 *  folder, so nobody sees it from then on, and answers what its data still
 *  owes. The caller owns the data alone. */
export function leaveEntries(userDataRoot: string, id: ProjectId, note: LeaveNote): LeftProject {
  const entry = join(projectsDir(userDataRoot), id)
  const name = `${LEFT_PREFIX}${id}~${randomUUID()}`
  writeFlushed(join(entry, LEAVE_FILE), JSON.stringify(note), "w")
  renameThroughSharing(entry, join(projectsDir(userDataRoot), name))
  const folders = join(projectsDir(userDataRoot), FOLDERS_DIR)
  for (const file of existsSync(folders) ? readdirSync(folders) : []) if (readFileSync(join(folders, file), "utf8") === id) rmSync(join(folders, file), { force: true })
  nameChange(userDataRoot, id)
  return { ...note, name }
}

/** Every project that `leaveEntries` took out and that still owes work. */
export function leftProjects(userDataRoot: string): readonly LeftProject[] {
  let names: readonly string[]
  try {
    names = readdirSync(projectsDir(userDataRoot)).filter((name) => name.startsWith(LEFT_PREFIX))
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return []
    throw error
  }
  return names.flatMap((name) => {
    try {
      const note: unknown = JSON.parse(readFileSync(join(projectsDir(userDataRoot), name, LEAVE_FILE), "utf8"))
      if (!isObject(note) || typeof note.root !== "string") return []
      return [{ name, root: note.root, ...(typeof note.store === "string" ? { store: note.store } : {}), ...(typeof note.into === "string" ? { into: note.into } : {}) }]
    } catch {
      // Another process deletes it now.
      return []
    }
  })
}

/** The record of a project that left. */
export function leftRecord(userDataRoot: string, { name }: LeftProject): RecordedProject | undefined {
  return recordedProject(userDataRoot, entryName(name))
}

/** The project with its folder where it is now, as the next open there would
 *  record it, or undefined when the folder is gone. Looks at the recorded path,
 *  and when another folder or none is there, for another name beside that path.
 *  `others` are the records that can say that the folder at the recorded path
 *  is another project's. Reads no record and writes nothing. */
export function locateProject(project: RecordedProject, others: Iterable<RecordedProject>): RecordedProject | undefined {
  const { id, root } = project
  const identity = identityAt(root)
  if (isOwnFolder(project, root, identity)) return placedAt(project, root)
  const beside = folderBeside(project)
  if (beside !== undefined) return placedAt(project, beside)
  if (identity === undefined || !continuesAt(project, root)) return undefined
  for (const other of others) if (other.id !== id && isOwnFolder(other, root, identity)) return undefined
  return project
}

/** Whether the project's own folder is where its record says. */
export function isAtRecordedPath(project: RecordedProject): boolean {
  return project.displaced === undefined && isOwnFolder(project, project.root, identityAt(project.root))
}

/** The project with its folder at `root`. A name that a person chose stays, and the folder's own name follows the folder. */
function placedAt(project: RecordedProject, root: string): RecordedProject {
  const { displaced: _displaced, ...kept } = project
  return { ...kept, root, label: project.label === folderLabel(project.root) ? folderLabel(root) : project.label }
}

/** Use the current record, not the lookup's snapshot: another service may
 *  have changed its color or last use while the folder was being located. */
function moveRecord(userDataRoot: string, id: ProjectId, root: string, folder: ProjectFolder): RecordedProject {
  const moved = changeProject(userDataRoot, id, (record) => {
    const next = { ...placedAt({ ...record, id }, root), folder }
    indexFolder(userDataRoot, next)
    return next
  })
  if (moved === undefined) throw new Error(`No project has the entry ${id}`)
  return moved
}

/** An atomic rename protects readers, but two writers could choose the same
 *  free color or replace one another's edits. SQLite supplies a cross-process
 *  write lock that dies with its owner. It holds no project data. Replace only
 *  records read inside the edit, then call nameChange for each affected id. */
export function editRecords<T>(userDataRoot: string, edit: (replace: (project: RecordedProject) => void) => T): T {
  using lock = new Database(join(projectsDir(userDataRoot), ".records-lock"), { create: true })
  applySqliteBusyTimeout(lock, 5_000)
  return lock.transaction(() => edit((project) => writeRecord(userDataRoot, project))).immediate()
}

/** Changes what the record of `id` says, and answers the record as it is
 *  then, or undefined for a project without a readable record. */
export function changeProject(userDataRoot: string, id: ProjectId, change: (project: ProjectRecord) => ProjectRecord): RecordedProject | undefined {
  if (!existsSync(projectsDir(userDataRoot))) return undefined
  return editRecords(userDataRoot, (replace) => {
    const project = recordedProject(userDataRoot, id)
    if (project === undefined) return undefined
    const next = { ...change(project), id }
    if (isDeepStrictEqual(next, project)) return project
    replace(next)
    nameChange(userDataRoot, id)
    if (next.colorSlot !== project.colorSlot) log.info("a project's color changed", { projectId: id, colorSlot: next.colorSlot })
    return next
  })
}

/** The label of a project that no person named. */
const folderLabel = (root: string): string => basename(root) || root

/** Names a file by its number and birth time, so a file that replaces it has
 *  another name. Undefined where no file is. */
export function fileIdentity(file: string): string | undefined {
  const stats = statSync(file, { bigint: true, throwIfNoEntry: false })
  return stats && `${stats.ino} ${stats.birthtimeNs}`
}

/** A write replaces the record. If permissions prevent even a stat of the
 *  file, the rename also changes the entry directory's modification time. */
export function projectRecordStamp(root: string, id: ProjectId, directory = false): string | undefined {
  const file = recordFile(root, id)
  if (!directory) {
    try {
      const identity = fileIdentity(file)
      return identity && digestOf(`${id}\0${identity}`)
    } catch {
      // The directory can still be visible from its parent.
    }
  }
  try {
    const entry = statSync(dirname(file), { bigint: true })
    return digestOf(`${id}\0dir ${entry.ino} ${entry.mtimeNs}`)
  } catch {
    return undefined
  }
}

type EntryRead =
  | { readonly kind: "recorded"; readonly project: RecordedProject }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" }

function readEntry(userDataRoot: string, id: ProjectId): EntryRead {
  const file = recordFile(userDataRoot, id)
  let contents: string
  try {
    contents = readFileSync(file, "utf8")
  } catch (error) {
    const code = errnoCode(error)
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" }
    return unreadable(id, errorMessage(error))
  }
  try {
    const record = decodeRecord(JSON.parse(contents))
    return record === undefined ? unreadable(id, "its shape is not one that this release knows") : { kind: "recorded", project: { ...record, id } }
  } catch (error) {
    return unreadable(id, errorMessage(error))
  }
}

const reportedUnreadable = new Set<string>()

/** Says once for each entry and process that a record was left as it is. */
function unreadable(id: ProjectId, reason: string): EntryRead {
  if (!reportedUnreadable.has(id)) log.warn("the record of a project cannot be read; it stays as it is", { projectId: id, reason })
  reportedUnreadable.add(id)
  return { kind: "unreadable" }
}

/** Names an entry. What this owner keeps beside the entries starts with a dot. */
export const isEntryName = (name: string): boolean => !name.startsWith(".")

function entryNames(userDataRoot: string): readonly ProjectId[] {
  try {
    return readdirSync(projectsDir(userDataRoot)).filter(isEntryName).map(entryName)
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return []
    throw error
  }
}

/** Whether the folder at the path of `project`, which is not the folder that
 *  the project had there, continues the project: the first one is gone, and both
 *  are the same place of the same repository. */
function continuesAt(project: RecordedProject, root: string): boolean {
  return project.root === root && project.displaced === undefined && folderBeside(project) === undefined
    && project.folder.origin !== undefined && checkoutAt(root).origin === project.folder.origin
}

/** What a file system that keeps no birth time answers for it. */
const NO_BIRTH = "0"

/** Whether the folder at `root`, which has `identity`, is the project's own
 *  one. Without a birth time the number alone recognizes no folder, because the
 *  file system gives it to the next folder that is made. So there only the
 *  project's own path counts, with the same origin or none as before. */
function isOwnFolder({ root: recorded, folder }: ProjectRecord, root: string, identity: FolderIdentity | undefined): boolean {
  if (identity === undefined || identity.number !== folder.number || identity.birth !== folder.birth) return false
  return identity.birth !== NO_BIRTH || (recorded === root && checkoutAt(root).origin === folder.origin)
}

/** The path of the project's own folder in the directory where it stood. */
function folderBeside(project: RecordedProject): string | undefined {
  const parent = dirname(project.root)
  let entries: readonly string[]
  try {
    entries = readdirSync(parent, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? [entry.name] : [])
  } catch {
    // Without its directory the folder is gone too.
    return undefined
  }
  return entries.map((entry) => join(parent, entry)).find((path) => isOwnFolder(project, path, identityAt(path)))
}

function identityAt(root: string): FolderIdentity | undefined {
  try {
    const stats = statSync(root, { bigint: true })
    return stats.isDirectory() ? { number: String(stats.ino), birth: String(stats.birthtimeNs) } : undefined
  } catch {
    // A folder that this user cannot reach is no folder that can be opened.
    return undefined
  }
}

/** What the checkout that holds `root` says of it. A project below the top of
 *  its checkout is another one than the project at the top. */
function checkoutAt(root: string): Pick<ProjectFolder, "origin" | "linked"> {
  const entry = containingGitEntry(root)
  if (entry === undefined) return {}
  try {
    const metadata = readGitMetadata(entry)
    if (metadata === undefined) return {}
    const origin = readGitOrigin(metadata)
    return {
      ...(origin === undefined ? {} : { origin: digestOf(`${origin}\0${relative(dirname(entry), root)}`).slice(0, 16) }),
      ...(isLinkedWorktree(metadata) ? { linked: true } : {}),
    }
  } catch {
    // A checkout whose files cannot be read names no origin.
    return {}
  }
}

const FOLDERS_DIR = ".folders"

/** Holds one file for each folder that was a project's, which is named by the
 *  folder and holds the entry's name. So the search from a start folder knows a
 *  renamed project without a look at every record. It is only a hint: the
 *  record decides, and it is written first, so no record lacks its hint. */
const folderIndexFile = (userDataRoot: string, { number, birth }: FolderIdentity): string => join(projectsDir(userDataRoot), FOLDERS_DIR, `${number}-${birth}`)

function indexFolder(userDataRoot: string, { id, folder }: RecordedProject): void {
  if (folder.birth === NO_BIRTH) return
  const file = folderIndexFile(userDataRoot, folder)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, id, { mode: 0o600 })
}

function indexedProject(userDataRoot: string, identity: FolderIdentity): ProjectId | undefined {
  try {
    return entryName(readFileSync(folderIndexFile(userDataRoot, identity), "utf8"))
  } catch {
    // Most folders are no project's.
    return undefined
  }
}

const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex")

/** The name of the `attempt`th entry that the project at `root` can take. */
function directoryName(root: string, attempt: number): ProjectId {
  const label = basename(root).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 40) || "project"
  return entryName(`${label}-${digestOf(root).slice(0, 8)}${attempt === 0 ? "" : `-${attempt}`}`)
}

type Removal = Required<Pick<ProjectRecord, "formerId" | "forgottenAt">>

/** Publish a missing entry with the removal in the same write. Unlike an open,
 *  conversion must never move a project or change an existing record. */
export function recordForgottenProject(userDataRoot: string, { root, formerId, forgottenAt }: Removal & { readonly root: string }): RecordedProject | undefined {
  const identity = identityAt(root)
  if (!identity) return undefined
  const projects = projectLookup(userDataRoot)
  if (projects.projectAt(root)) return undefined
  return createEntry(userDataRoot, root, { ...identity, ...checkoutAt(root) }, projects.all(), { formerId, forgottenAt })
}

function createEntry(userDataRoot: string, root: string, folder: ProjectFolder, others: readonly RecordedProject[], removed?: Removal): RecordedProject {
  ensureProjectsDir(userDataRoot)
  for (let attempt = 0; ; attempt += 1) {
    const id = directoryName(root, attempt)
    const existing = readEntry(userDataRoot, id)
    if (existing.kind === "absent") {
      const project: RecordedProject = { id, version: 1, root, folder, label: folderLabel(root), address: newAddress(id, root, others), ...removed }
      indexFolder(userDataRoot, project)
      if (publishEntry(userDataRoot, project)) return project
    }
    // Another process that opens this folder at the same time made the entry.
    const made = recordedProject(userDataRoot, id)
    if (made !== undefined && isOwnFolder(made, root, folder)) return made
  }
}

function newAddress(id: ProjectId, root: string, others: readonly RecordedProject[]): ProjectAddress {
  const name = others.some((project) => project.address.name === root) ? id : root
  return { name, port: claimProjectWebPort(name, new Set(others.map((project) => project.address.port))) }
}

/** One path belongs to one project. */
function displace(userDataRoot: string, owner: RecordedProject, others: readonly RecordedProject[]): void {
  for (const other of others) {
    if (other.id !== owner.id && other.root === owner.root && other.displaced === undefined) changeProject(userDataRoot, other.id, (record) => ({ ...record, displaced: true }))
  }
}

/** Puts a new entry in its place by the rename of a whole folder. Answers
 *  false when another process has the entry's name. The record gets no name of
 *  its own first, such as a link: Windows then refuses for good to replace some
 *  of the records. */
function publishEntry(userDataRoot: string, project: RecordedProject): boolean {
  const pending = pendingPath(userDataRoot, project.id)
  let placed = true
  try {
    mkdirSync(pending, { mode: 0o700 })
    writeWhole(join(pending, RECORD_FILE), project)
    renameThroughSharing(pending, join(projectsDir(userDataRoot), project.id), {
      ...systemSharingRetry,
      rename(from, to) {
        try {
          renameSync(from, to)
        } catch (error) {
          // Windows names a taken name and a folder that a scanner holds by the same code, and only the second one clears.
          if (!existsSync(to)) throw error
          placed = false
        }
      },
    })
  } finally {
    removeThroughSharing(pending)
  }
  if (placed) nameChange(userDataRoot, project.id)
  return placed
}

/** Replaces the record of an entry by one step. */
function writeRecord(userDataRoot: string, project: RecordedProject): void {
  const pending = pendingPath(userDataRoot, project.id)
  try {
    writeWhole(pending, project)
    const place = process.platform === "win32" ? renameThroughSharing : renameSync
    place(pending, recordFile(userDataRoot, project.id))
  } finally {
    rmSync(pending, { force: true })
  }
}

/** A path beside the entries that no other write uses and that no reader takes for an entry. */
const pendingPath = (userDataRoot: string, id: ProjectId): string => join(projectsDir(userDataRoot), `.${id}~${randomUUID()}`)

function writeWhole(path: string, { id: _id, ...record }: RecordedProject): void {
  writeFlushed(path, `${JSON.stringify(record, null, 2)}\n`, "wx")
}

function writeFlushed(path: string, text: string, flag: "w" | "wx"): void {
  const file = openSync(path, flag, 0o600)
  try {
    writeFileSync(file, text)
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

/** Notify registry readers that the record or a lane listing changed. */
export function nameChange(userDataRoot: string, id: ProjectId): void {
  const path = changesFile(userDataRoot)
  const file = openSync(path, "a", 0o600)
  let size: number
  try {
    writeFileSync(file, `${id}\n`)
    size = fstatSync(file).size
  } finally {
    closeSync(file)
  }
  // A reader that finds less than it read already asks for every entry.
  if (size > CHANGES_LIMIT) truncateSync(path, 0)
}

function decodeRecord(value: unknown): ProjectRecord | undefined {
  if (!isObject(value) || value.version !== 1 || typeof value.root !== "string" || typeof value.label !== "string") return undefined
  const folder = decodeFolder(value.folder)
  const { address, displaced, lastAttachedAt, colorSlot, forgottenAt, formerId, checkedStore, notProjects } = value
  const stay = decodeStay(value.stay)
  if (folder === undefined || !isObject(address) || typeof address.name !== "string" || typeof address.port !== "number") return undefined
  return {
    version: 1,
    root: value.root,
    folder,
    ...(displaced === true ? { displaced } : {}),
    label: value.label,
    ...(typeof lastAttachedAt === "number" ? { lastAttachedAt } : {}),
    ...(isProjectColorSlot(colorSlot) ? { colorSlot } : {}),
    ...(typeof forgottenAt === "number" ? { forgottenAt } : {}),
    ...(typeof formerId === "string" ? { formerId } : {}),
    ...(isObject(checkedStore) && typeof checkedStore.file === "string" && typeof checkedStore.tracked === "boolean" ? { checkedStore: { file: checkedStore.file, tracked: checkedStore.tracked, ...(checkedStore.provisional === true ? { provisional: true } : {}) } } : {}),
    address: { name: address.name, port: address.port },
    ...(stay === undefined ? {} : { stay }),
    ...(Array.isArray(notProjects) ? { notProjects: notProjects.filter((id): id is string => typeof id === "string") } : {}),
  }
}

function decodeFolder(value: unknown): ProjectFolder | undefined {
  if (!isObject(value) || typeof value.number !== "string" || typeof value.birth !== "string") return undefined
  return {
    number: value.number,
    birth: value.birth,
    ...(typeof value.origin === "string" ? { origin: value.origin } : {}),
    ...(value.linked === true ? { linked: true } : {}),
  }
}

function isObject(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
