/** What an open of a project does about the place of its data before anything
 *  reads the store (ARCH-DIRECTORIES-040), as one synchronous unit that one
 *  process at a time runs.
 *
 *  A move only links and renames, so it takes no space and no time that grows
 *  with the data. One rename is the move: it puts a stub over the store in the
 *  project's folder. Before it that folder counts, and what the attempt left in
 *  the entry does not. After it the entry counts, and a note there says what the
 *  move still owes. The store gets its name in the entry last, so a process that
 *  finds the name finds everything. The next open finishes a cut move, whatever
 *  its build. */

import { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { basename, join } from "node:path"

import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs } from "../../../infra/diagnostics/operation-log.js"
import { globalConfigFile, PROMPT_HISTORY_FILE, resolveComposerHistoryPath, resolveEventStoreDbFile, SESSION_ARTIFACT_ROOTS } from "../../../infra/platform/files/paths.js"
import { openStateDirectory, projectStateDir, stateInEntry, type ProjectEntryDir, type ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { isSharingRefusal } from "../../../infra/platform/files/windows/windows-file-replacement.js"
import { changeProject, entryName, fileIdentity } from "../../../infra/projects/project-records.js"
import type { ProjectStay } from "../../../infra/projects/project-stay.js"
import { holdsStore, MOVE_NOTE, PlaceLook } from "../../../infra/projects/project-place.js"
import { startRefusalOf } from "../../../protocol/runtime/serve-handshake.js"
import { installedStoreJoins } from "../../module-contract/module-catalog.js"
import { COMMAND_HANDOVER_IN_FLIGHT_KIND } from "../../session/command-handover.js"
import { isKeptApart, KEPT_FILES } from "../../workspace-state/former-data-folder.js"
import { type ChatsElsewhere, writeStubFile, readEarlierChats, stubIn, recordEarlierChats } from "../../workspace-state/moved-store.js"
import { acquireProjectStateGeneration, isLock, type ProjectStateGeneration } from "../../workspace-state/project-state-lease.js"
import { DATABASE_MEMBERS, EVENT_STORE_MEMBER } from "../../workspace-state/store-files.js"
import { createStampedDatabase, ENTRIES_STATE_EPOCH, requireCurrentGeneration } from "../../workspace-state/workspace-state-generation.js"
import { OPEN_MARKER, withProjectClaims } from "../runtime/project-serving-lane.js"
import { bring, flush, foldStore, heldOnWindows, place } from "./data-files.js"
import { countWaitingChats, joinProjectData } from "./join-project-data.js"
import { convertProjectSettings } from "./project-settings-conversion.js"

const log = Log.create({ service: "project-place" })

/** How long an open waits for one that moves or joins the data. A join copies
 *  the chats of a whole store, so the wait is longer than any that was seen. */
const OTHER_OPEN_WAIT_MS = 10 * 60_000

/** Told before each step. A test stops there, as a kill would. */
export type PlaceStep = (name: string) => void

/** What an open knows of a project before it looks at the project's folders.
 *  It crosses to a Worker, so it holds plain values only. */
export interface PlaceFacts {
  readonly userDataRoot: string
  readonly projectRoot: string
  readonly entryDir: ProjectEntryDir
  /** The project's name that a rename keeps (`ProjectRecord.address`). */
  readonly addressName: string
  /** The project's first path, whose settings a rename left behind, unless another project has that path now. */
  readonly formerRoots: readonly string[]
  /** The person chose the Flywheel folder for the data of the projects. */
  readonly chosen: boolean
  /** The running build opened a project on this machine before. */
  readonly proven: boolean
  /** The project's folder is on the disk of the user folder. */
  readonly oneDisk: boolean
  /** Git tracks the store in the project's folder, or a side file of it. */
  readonly storeTracked: boolean
  /** The files that Git tracks in the project's `.flywheel` folder, as POSIX paths below it. Absent when no Git can say. */
  readonly tracked?: readonly string[]
  /** Why Git may track files there that `tracked` does not name. */
  readonly doubt?: string
}

type PlaceWork =
  | { readonly kind: "finish" | "join" | "move" | "convert" | "clear-stub" }
  | { readonly kind: "start-beside-stub"; readonly elsewhere: ChatsElsewhere }

/** The work that a wrong answer of Git would let change what a repository brought. A stub holds no chats. */
const NEEDS_GIT: ReadonlySet<PlaceWork["kind"]> = new Set(["move", "join", "convert"])

/** Why data stays: the kind that a person is told, and the words of the log. */
interface Stay extends ProjectStay {
  readonly detail: string
}

interface MoveNote {
  /** What the move brings beside the store. */
  readonly names: readonly string[]
  /** The store that moves, as `fileIdentity` names it. */
  readonly store: string
}

/** What the open owes, or undefined for data that is where it belongs. Reads
 *  only, and takes what `look` saw already. */
export function pendingWork({ chosen, proven, oneDisk, storeTracked, ...project }: Omit<PlaceFacts, "formerRoots" | "tracked" | "doubt">, look = new PlaceLook(project)): PlaceWork | undefined {
  const former = projectStateDir(project.projectRoot)
  // The account home as a project has its data among the account's own.
  if (former === project.userDataRoot) return undefined
  // A cut move owes its work to the entry, and it leaves a tracked store as it is.
  if (look.moveUnfinished) return { kind: "finish" }
  if (storeTracked) return undefined
  const inProject = look.projectHasStore
  if (look.entryHasStore) return inProject ? { kind: "join" } : undefined
  const elsewhere = inProject ? undefined : stubIn(former)
  if (elsewhere !== undefined && !existsSync(join(elsewhere.entry, EVENT_STORE_MEMBER))) return { kind: "start-beside-stub", elsewhere }
  if (chosen && proven && oneDisk && inProject) return { kind: "move" }
  // A copy of a moved project's folder has the stub too, and is a project of its own.
  if (elsewhere !== undefined && !(chosen && oneDisk)) return { kind: "clear-stub" }
  return chosen && proven && !oneDisk && !look.settingsInEntry ? { kind: "convert" } : undefined
}

/** Does the work that `pendingWork` names, as the only process that has the
 *  project open. A process that does it already is waited for. Data that cannot
 *  move stays and works where it is, one record says why, and the next open
 *  tries again. */
export async function settleProjectData(facts: PlaceFacts, step: PlaceStep = () => {}): Promise<void> {
  const former = projectStateDir(facts.projectRoot)
  const folder = openStateDirectory(former, ".", { privateDirectories: true })
  try {
    await withProjectClaims(folder, OTHER_OPEN_WAIT_MS, (claimed) => {
      for (let done: PlaceWork["kind"] | undefined; ;) {
        // A finished move can leave another store to join, and no other work follows one that data refused.
        const work = pendingWork(facts)
        if (work === undefined) return recordStay(facts, undefined)
        if (work.kind === done) return
        done = work.kind
        if (facts.doubt !== undefined && NEEDS_GIT.has(work.kind)) return recordStay(facts, work, { reason: "git-silent", detail: facts.doubt })
        if (claimed) return recordStay(facts, work, OPEN_ELSEWHERE)
        const stay = alone(former, () => doPlaceWork(facts, former, work, step))
        if (stay?.waiting !== undefined) {
          const { waiting, ...another } = stay
          if (work.kind !== "join") return recordStay(facts, work, another)
          const count = countWaitingChats(former, stateInEntry(facts.entryDir))
          return recordStay(facts, work, { ...another, waiting: { ...waiting, ...(count === undefined ? {} : { count }) } })
        }
        if (stay !== undefined) return recordStay(facts, work, stay)
      }
    })
  } finally {
    folder.close()
    try {
      // The lock of a project that is all in its entry must not leave an empty folder.
      rmdirSync(former)
    } catch {
      // It holds something, or another process has it.
    }
  }
}

const OPEN_ELSEWHERE: Stay = { reason: "open-elsewhere", detail: "another process has the project open" }

/** Keeps in the project's record why this open does not move or join its data,
 *  for the clients that say it, and writes it to the log. Without a stay it
 *  removes the one of an earlier open. */
export function recordStay(facts: Pick<PlaceFacts, "userDataRoot" | "projectRoot" | "entryDir">, work: undefined): void
export function recordStay(facts: Pick<PlaceFacts, "userDataRoot" | "projectRoot" | "entryDir">, work: PlaceWork, stay: Stay): void
export function recordStay({ userDataRoot, projectRoot, entryDir }: Pick<PlaceFacts, "userDataRoot" | "projectRoot" | "entryDir">, work: PlaceWork | undefined, stay?: Stay): void {
  if (work !== undefined && stay !== undefined) log.info("the data of a project stays where it is; the next open tries again", { projectRoot, work: work.kind, reason: stay.detail, ...(stay.waiting?.count === undefined ? {} : { waiting: stay.waiting.count }) })
  changeProject(userDataRoot, entryName(basename(entryDir)), ({ stay: _earlier, ...record }) => {
    if (stay === undefined) return record
    const { detail: _detail, ...kept } = stay
    return { ...record, stay: kept }
  })
}

/** Runs `work` while this process owns the store in `stateDir` alone. Answers
 *  what `work` answers, or why it did not run. A stay with `waiting` names an
 *  owner on another system. */
export function alone(stateDir: ProjectStateDir, work: () => Stay | undefined): Stay | undefined {
  let generation: ProjectStateGeneration
  try {
    generation = acquireProjectStateGeneration(openStateDirectory(stateDir))
  } catch (error) {
    const refusal = startRefusalOf(error)
    if (refusal?.kind === "open-on-another-system") return { reason: "another-system", detail: "another system may have the project open", waiting: { since: refusal.since, running: refusal.running } }
    throw error
  }
  try {
    return generation.otherOwnersLive ? { reason: "open-elsewhere", detail: "another process has the store open" } : work()
  } finally {
    generation.release()
  }
}

/** Answers why the data stays, or undefined when the work is done. */
function doPlaceWork(facts: PlaceFacts, former: ProjectStateDir, work: PlaceWork, step: PlaceStep): Stay | undefined {
  switch (work.kind) {
    case "finish": return finishMove(facts, former, step)
    case "move": return beginMove(facts, former, step) ?? finishMove(facts, former, step)
    case "join": return joinSecondStore(facts, former, step)
    case "convert": return convertInPlace(facts, former)
    case "start-beside-stub": return startBesideStub(facts, former, work.elsewhere)
    case "clear-stub":
      rmSync(resolveEventStoreDbFile(former))
      return undefined
  }
}

const fileHeld = (file: string): Stay => ({ reason: "file-held", file, detail: `a program holds ${file}` })

const noteFile = ({ entryDir }: PlaceFacts): string => join(entryDir, MOVE_NOTE)
const partFile = ({ entryDir }: PlaceFacts): string => `${resolveEventStoreDbFile(stateInEntry(entryDir))}.part`

function readNote(facts: PlaceFacts): MoveNote {
  // SAFETY: only `beginMove` writes the note, whole and by one rename.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: this module alone writes the note, by one rename
  return JSON.parse(readFileSync(noteFile(facts), "utf8")) as MoveNote
}

function beginMove(facts: PlaceFacts, former: ProjectStateDir, step: PlaceStep): Stay | undefined {
  const { entryDir } = facts
  const store = resolveEventStoreDbFile(former)
  const part = partFile(facts)
  discardAttempt(facts, former)
  step("fold")
  const refusal = unreadySettings(facts) ?? unreadyStore(facts, former)
  if (refusal !== undefined) return refusal
  const names = readdirSync(former).filter((name) => name !== EVENT_STORE_MEMBER && !isLock(name))
  const held = heldOnWindows(former, names.filter((name) => name !== "log"))
  if (held !== undefined) return fileHeld(held)
  step("link")
  try {
    linkSync(store, part)
  } catch (error) {
    return { reason: "no-links", detail: `the file system refuses the link: ${errorMessage(error)}` }
  }
  step("note")
  const note: MoveNote = { names, store: fileIdentity(store) ?? "" }
  writeFileSync(`${noteFile(facts)}.part`, JSON.stringify(note), { mode: 0o600 })
  flush(`${noteFile(facts)}.part`)
  place(`${noteFile(facts)}.part`, noteFile(facts))
  flush(entryDir)
  step("stub")
  const refused = putStubOverStore(facts, former)
  if (refused !== undefined) discardAttempt(facts, former)
  return refused
}

/** Removes what an attempt left that did not put the stub. Until the stub the project's folder counts. */
function discardAttempt(facts: PlaceFacts, former: ProjectStateDir): void {
  const note = noteFile(facts)
  for (const left of [note, `${note}.part`, partFile(facts)]) rmSync(left, { force: true })
  discardStagedStores(former)
}

/** The conversion of the settings needs a file of the account that can be read. */
function unreadySettings({ userDataRoot }: PlaceFacts): Stay | undefined {
  const file = globalConfigFile(userDataRoot)
  if (!existsSync(file)) return undefined
  try {
    Bun.TOML.parse(readFileSync(file, "utf8"))
    return undefined
  } catch {
    return { reason: "settings-unreadable", detail: "flywheel.toml cannot be read" }
  }
}

/** Brings the settings that the account's file has for a project whose data is
 *  in its entry. A fault of that file must not stop the open. The entry then has
 *  no settings file, so that file stays in force, and the next open tries again. */
export function takeSettings({ userDataRoot, projectRoot, entryDir, formerRoots }: Pick<PlaceFacts, "userDataRoot" | "projectRoot" | "entryDir" | "formerRoots">): void {
  try {
    convertProjectSettings({ userDataRoot }, { projectRoot, settingsDir: entryDir }, formerRoots)
  } catch (error) {
    log.warn("the settings of a project stay in flywheel.toml; the next open tries again", { projectRoot, error: errorMessage(error) })
  }
}

/** Folds the databases of the folder, and answers why the event store cannot leave it. */
function unreadyStore({ entryDir }: PlaceFacts, former: ProjectStateDir): Stay | undefined {
  const store = resolveEventStoreDbFile(former)
  const refusal = foldEventStore(former)
  if (refusal !== undefined) return refusal
  for (const name of DATABASE_MEMBERS) {
    if (name === EVENT_STORE_MEMBER || !name.endsWith(".sqlite") || !existsSync(join(former, name))) continue
    const fault = foldStore(join(former, name))
    if (fault !== undefined) return { ...fileHeld(name), detail: `${name} is in use: ${errorMessage(fault)}` }
  }
  const db = new Database(store, { readonly: true })
  try {
    // A supervisor writes the end of such a command into this folder by its path.
    const running = db.query("select 1 from sqlite_schema where name = 'in_flight'").get() !== null
      && db.query("select 1 from in_flight where kind = ? limit 1").get(COMMAND_HANDOVER_IN_FLIGHT_KIND) !== null
    if (running) return { reason: "command-runs", detail: "a command that an earlier build handed over runs" }
    const earlier = readEarlierChats(db)
    // The Flywheel that has the earlier chats joins this store to them, and finds it only here.
    return earlier === undefined || earlier.entry === entryDir ? undefined : { reason: "earlier-chats-elsewhere", detail: "the earlier sessions of the project are in another Flywheel folder" }
  } finally {
    db.close()
  }
}

/** Folds the event store of a folder, and answers why this release does not
 *  work on it. A fold writes, also through a link and into the store of a newer
 *  release, so the store is judged before it. A version that only the log
 *  states shows after it. */
export function foldEventStore(stateDir: ProjectStateDir): Stay | undefined {
  const unreadable = unreadableStore(stateDir)
  if (unreadable !== undefined) return unreadable
  const fault = foldStore(resolveEventStoreDbFile(stateDir))
  return fault === undefined ? unreadableStore(stateDir) : { ...fileHeld(EVENT_STORE_MEMBER), detail: `${EVENT_STORE_MEMBER} is in use: ${errorMessage(fault)}` }
}

/** Why this release does not read the store of a folder. */
export function unreadableStore(stateDir: ProjectStateDir): Stay | undefined {
  const folder = openStateDirectory(stateDir)
  try {
    requireCurrentGeneration(folder, resolveEventStoreDbFile(stateDir))
    return undefined
  } catch (error) {
    return { reason: "store-unreadable", detail: errorMessage(error) }
  } finally {
    folder.close()
  }
}

/** Names a file that takes the place of a store by one rename. No file of a person or a repository has the random name,
 *  so an open that was cut while it made one can be recognized by the name alone. */
const STAGED_STORE = new RegExp(`^${RegExp.escape(EVENT_STORE_MEMBER)}\\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.(?:stub|new)(?:-journal)?$`)
const stagedStore = (stateDir: ProjectStateDir, kind: "stub" | "new"): string => `${resolveEventStoreDbFile(stateDir)}.${randomUUID()}.${kind}`

/** Removes the files that a cut open made to take the place of the store. The caller owns the store alone. */
function discardStagedStores(stateDir: ProjectStateDir): void {
  for (const name of readdirSync(stateDir)) if (STAGED_STORE.test(name)) rmSync(join(stateDir, name), { force: true })
}

/** Puts the stub over the store by one rename. Answers why the store stays: a
 *  program that only reads it, such as a scanner, lets it be folded and linked,
 *  and still refuses the rename on Windows. */
export function putStubOverStore({ entryDir }: Pick<PlaceFacts, "entryDir">, former: ProjectStateDir): Stay | undefined {
  discardStagedStores(former)
  const stub = stagedStore(former, "stub")
  writeStubFile(stub, ENTRIES_STATE_EPOCH, { entry: entryDir, computer: hostname() })
  flush(stub)
  try {
    place(stub, resolveEventStoreDbFile(former))
  } catch (error) {
    rmSync(stub, { force: true })
    if (!isSharingRefusal(error)) throw error
    return fileHeld(EVENT_STORE_MEMBER)
  }
  flush(former)
  return undefined
}

function finishMove(facts: PlaceFacts, former: ProjectStateDir, step: PlaceStep): Stay | undefined {
  const { entryDir, projectRoot } = facts
  const started = performance.now()
  const note = readNote(facts)
  const store = resolveEventStoreDbFile(former)
  const named = resolveEventStoreDbFile(stateInEntry(entryDir))
  if (!existsSync(named)) {
    if (holdsStore(former) && fileIdentity(store) === note.store) {
      // Cut before the stub: the project's folder still counts, and the move begins again if it can.
      discardAttempt(facts, former)
      return undefined
    }
    // The data is between its two places, so the project has no store to open until Git says which files stay.
    if (facts.tracked === undefined) throw new Error(`The move of the data of ${projectRoot} was cut, and it cannot end: ${facts.doubt}.`)
    const tracked = new Set(facts.tracked)
    step("settings")
    takeSettings(facts)
    step("others")
    // A store that took the place of the stub has databases and chats of its own beside it, and they come when it joins.
    const joinsLater = new Set(holdsStore(former) ? [...DATABASE_MEMBERS, ...SESSION_ARTIFACT_ROOTS, ...installedStoreJoins().map(({ folder }) => folder), OPEN_MARKER] : [])
    const kept = join(entryDir, KEPT_FILES)
    for (const name of note.names) {
      if (joinsLater.has(name)) continue
      if (isKeptApart(name)) mkdirSync(kept, { recursive: true, mode: 0o700 })
      bring(former, isKeptApart(name) ? kept : entryDir, name, tracked)
      step(`brought ${name}`)
    }
    step("name")
    place(partFile(facts), named)
    flush(entryDir)
  }
  step("clean")
  rmSync(noteFile(facts))
  step("done")
  log.info("the data of a project moved into the Flywheel folder", { projectRoot, entry: entryDir, entries: note.names.length, durationMs: durationMs(started) })
  return undefined
}

function joinSecondStore(facts: PlaceFacts, former: ProjectStateDir, step: PlaceStep): Stay | undefined {
  const { projectRoot, entryDir, addressName } = facts
  const into = stateInEntry(entryDir)
  return alone(into, () => {
    step("fold")
    const refusal = unreadableStore(into) ?? foldEventStore(former)
    if (refusal !== undefined) return refusal
    joinProjectData({ projectRoot, addressName, from: former, into, tracked: new Set(facts.tracked), restFollows: false, step })
    step("stub")
    const refused = putStubOverStore(facts, former)
    step("done")
    return refused
  })
}

/** Leaves the data on its own disk, and brings the settings and the prompt
 *  history into the entry. The store refuses an earlier release first, because
 *  such a release would not see them. The settings file is written last: it says
 *  that this is done. */
function convertInPlace(facts: PlaceFacts, former: ProjectStateDir): Stay | undefined {
  const { projectRoot, userDataRoot, entryDir, formerRoots } = facts
  const store = resolveEventStoreDbFile(former)
  const refusal = unreadySettings(facts)
  if (refusal !== undefined) return refusal
  if (holdsStore(former)) {
    const unready = foldEventStore(former)
    if (unready !== undefined) return unready
    const db = new Database(store)
    try {
      db.exec(`pragma user_version = ${ENTRIES_STATE_EPOCH}`)
    } finally {
      db.close()
    }
  } else {
    rmSync(store, { force: true })
    createStore(former, ENTRIES_STATE_EPOCH)
  }
  const prompts = resolveComposerHistoryPath({ stateDir: former })
  if (existsSync(prompts)) {
    copyFileSync(prompts, join(entryDir, PROMPT_HISTORY_FILE))
    flush(join(entryDir, PROMPT_HISTORY_FILE))
  }
  convertProjectSettings({ userDataRoot }, { projectRoot, settingsDir: entryDir }, formerRoots)
  rmSync(prompts, { force: true })
  log.info("the settings of a project on another disk are in the Flywheel folder, and its data stays", { projectRoot, entry: entryDir })
  return undefined
}

function startBesideStub({ projectRoot }: PlaceFacts, former: ProjectStateDir, elsewhere: ChatsElsewhere): undefined {
  startStore(former, ENTRIES_STATE_EPOCH, (db) => { recordEarlierChats(db, elsewhere) })
  log.info("the earlier chats of the project are in a Flywheel folder that this Flywheel cannot reach; new ones stay in the project's folder", { projectRoot, ...elsewhere })
  return undefined
}

/** Puts an empty store into a folder by one rename, over a stub that is there. */
export function startStore(stateDir: ProjectStateDir, epoch: number, also?: (db: Database) => void): void {
  const store = resolveEventStoreDbFile(stateDir)
  discardStagedStores(stateDir)
  const fresh = stagedStore(stateDir, "new")
  createStore(stateDir, epoch, also, fresh)
  place(fresh, store)
}

function createStore(stateDir: ProjectStateDir, epoch: number, also?: (db: Database) => void, file = resolveEventStoreDbFile(stateDir)): void {
  const folder = openStateDirectory(stateDir)
  try {
    createStampedDatabase(folder, file, epoch, also)
  } finally {
    folder.close()
  }
}
