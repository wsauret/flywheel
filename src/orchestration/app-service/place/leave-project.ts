/** Ends a project because a person said so: its data is deleted, or its chats
 *  join another project, which gets its folder.
 *
 *  One rename takes the entry out of the entries, so nobody ever sees half a
 *  project. Before it nothing changed. After it the folder of the former entry
 *  says what is owed (`LeaveNote`), and each step can run again. So a cut end is
 *  finished by the next open of that folder, and by the next start of the
 *  account service, whatever its build. */

import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs"
import { join } from "node:path"

import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { durationMs } from "../../../infra/diagnostics/operation-log.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { directoryExists } from "../../../infra/platform/files/directory-authorities.js"
import { projectWebTokenPath, resolveEventStoreDbFile } from "../../../infra/platform/files/paths.js"
import { openExistingStateDirectory, openStateDirectory, projectEntryDir, projectStateDir, type ProjectStateDir, stateInEntry } from "../../../infra/platform/files/project-state-directory.js"
import { isSharingRefusal, removeThroughSharing } from "../../../infra/platform/files/windows/windows-file-replacement.js"
import { withLockIn } from "../../../infra/process/locks/ownership-file-lock.js"
import { PlaceLook } from "../../../infra/projects/project-place.js"
import { fileIdentity, leaveEntries, type LeaveNote, leftProjects, type LeftProject, leftRecord, locateProject, placeProject, type ProjectId, recordedProject, recordedProjects, entryName, type RecordedProject } from "../../../infra/projects/project-records.js"
import type { ProjectStay } from "../../../infra/projects/project-stay.js"
import { holderOnAnotherSystem } from "../../../protocol/runtime/project-holder.js"
import type { ProjectRefusal } from "../../../protocol/runtime/project-acts.js"
import { startRefusalOf } from "../../../protocol/runtime/serve-handshake.js"
import { ENTRY_FILES } from "../../workspace-state/former-data-folder.js"
import { stubIn } from "../../workspace-state/moved-store.js"
import { acquireProjectStateGeneration, isLock, type ProjectStateGeneration } from "../../workspace-state/project-state-lease.js"
import { DATABASE_MEMBERS, EVENT_STORE_MEMBER } from "../../workspace-state/store-files.js"
import { CREATED_STATE_EPOCH } from "../../workspace-state/workspace-state-generation.js"
import { projectHolder } from "../runtime/project-serving-lane.js"
import { bring, holdsTracked, isFolder } from "./data-files.js"
import { joinProjectData } from "./join-project-data.js"
import { alone, foldEventStore, type PlaceStep, putStubOverStore, startStore, takeSettings, unreadableStore } from "./project-data-work.js"
import { dropProjectSettings, requireReadableSettings } from "./project-settings-conversion.js"
import { checkedFolder } from "./tracked-store.js"

const log = Log.create({ service: "project-place" })

/** How long an open waits for another process that finishes the same end. */
const OTHER_PROCESS_WAIT_MS = 10 * 60_000
const LEAVE_LOCK = "project-leave.lock"

export interface LeaveRequest {
  readonly userDataRoot: string
  readonly project: ProjectId
  /** The project that gets the chats and the folder. Without it the data is deleted. */
  readonly into?: ProjectId
}

/** Ends `project`. The caller closed both projects in this service. Answers why
 *  not, having changed nothing, while any other process uses one of them. Once
 *  the entry left, the project has ended, also when Windows refuses the rest
 *  for as long as a program holds a file. Rejects when the rest failed for
 *  another reason, and it is still owed then. */
export async function leaveProject({ userDataRoot, project: id, into }: LeaveRequest, run: OwnedCommandRunner, step: PlaceStep = () => {}): Promise<ProjectRefusal | undefined> {
  const others = recordedProjects(userDataRoot)
  const project = recordedProject(userDataRoot, id)
  const target = into && recordedProject(userDataRoot, into)
  if (project === undefined || (into !== undefined && target === undefined)) return { kind: "unknown" }
  const folder = locateProject(project, others)?.root
  const inFolder = folder === undefined ? undefined : projectStateDir(folder)
  if (inFolder === userDataRoot) return { kind: "account-home" }
  try {
    requireReadableSettings({ userDataRoot })
  } catch (error) {
    const [what] = errorMessage(error).split("\n")
    return { kind: "failed", message: `Nothing was changed. ${what}. Correct the file, then try again.` }
  }
  // Git says which files the repository brought before anything changes.
  if (folder !== undefined && into === undefined) {
    const { doubt } = await checkedFolder(userDataRoot, { ...project, root: folder }, run)
    if (doubt !== undefined) return { kind: "failed", message: `Nothing was deleted, because ${doubt}. Try again later.` }
  }
  const entry = stateInEntry(projectEntryDir(userDataRoot, id))
  const places = [entry, ...(inFolder !== undefined && directoryExists(inFolder) ? [inFolder] : []), ...(into === undefined ? [] : [stateInEntry(projectEntryDir(userDataRoot, into))])]
  const held: ProjectStateGeneration[] = []
  let left: LeftProject
  try {
    for (const place of places) {
      const refusal = holdAlone(place, held)
      if (refusal !== undefined) return { ...refusal, ...(target !== undefined && place === places.at(-1) ? { label: target.label } : {}) }
    }
    if (into !== undefined && holdsStoreFile(entry)) {
      const unready = (holdsStoreFile(stateInEntry(projectEntryDir(userDataRoot, into))) ? unreadableStore(stateInEntry(projectEntryDir(userDataRoot, into))) : undefined) ?? foldEventStore(entry)
      if (unready !== undefined) return failed(unready)
    }
    const leaves = into === undefined && inFolder !== undefined ? identitiesOf(inFolder) : []
    const note: LeaveNote = { root: folder ?? project.root, ...(leaves.length === 0 ? {} : { store: leaves.join(BETWEEN_IDENTITIES) }), ...(into === undefined ? {} : { into }) }
    step("leave")
    if (target !== undefined) takeSettingsOfPath(userDataRoot, target)
    // Windows renames no folder that holds an open file, also when that file is this process's own lock. It then refuses the
    // rename for anybody who came between.
    if (process.platform === "win32") for (const generation of held.splice(0)) generation.release()
    left = leaveEntries(userDataRoot, id, note)
  } catch (error) {
    if (!isSharingRefusal(error)) throw error
    return { kind: "failed", message: `Nothing was changed, because a program holds a file in ${entry}. Close that program, then try again.` }
  } finally {
    for (const generation of held.toReversed()) generation.release()
  }
  try {
    await finish(userDataRoot, left, run, step)
  } catch (error) {
    if (!isSharingRefusal(error)) throw error
    log.warn("the end of a project is not finished, because a program holds a file of it; the next open of the folder or the next start tries again", { left: left.name, error: errorMessage(error) })
  }
  return undefined
}

const BETWEEN_IDENTITIES = "/"

/** Names a data folder and the store in it. A start that was cut leaves a folder with a log and no store, and what a
 *  later project makes there has another name for one of the two. */
const identitiesOf = (stateDir: ProjectStateDir): readonly string[] => [stateDir, resolveEventStoreDbFile(stateDir)].flatMap((path) => fileIdentity(path) ?? [])

const holdsStoreFile = (stateDir: ProjectStateDir): boolean => existsSync(resolveEventStoreDbFile(stateDir))

const failed = ({ detail }: ProjectStay & { readonly detail: string }): ProjectRefusal => ({ kind: "failed", message: `Nothing was changed, because ${detail}.` })

/** Takes the data folder `stateDir` for this process alone, and adds the hold
 *  to `held`. Answers who has it instead. */
function holdAlone(stateDir: ProjectStateDir, held: ProjectStateGeneration[]): ProjectRefusal | undefined {
  const by = projectHolder(stateDir)
  if (by !== undefined) return { kind: "held", by }
  try {
    const generation = acquireProjectStateGeneration(openStateDirectory(stateDir))
    held.push(generation)
    return generation.otherOwnersLive ? { kind: "failed", message: "Nothing was changed, because another Flywheel process has the project open. Close it, then try again." } : undefined
  } catch (error) {
    const refusal = startRefusalOf(error)
    if (refusal?.kind === "open-on-another-system") return { kind: "held", by: holderOnAnotherSystem(refusal) }
    return { kind: "failed", message: errorMessage(error) }
  }
}

/** The ends that were cut, or only those that the open of `project` has to
 *  wait for: they still have something in its folder or its entry. */
export function unfinishedEnds(userDataRoot: string, project?: Pick<RecordedProject, "id" | "root">): readonly LeftProject[] {
  return leftProjects(userDataRoot).filter((left) => project === undefined || left.root === project.root || left.into === project.id)
}

/** Finishes each of `unfinishedEnds`. An end that cannot be finished stays, and
 *  the next call tries again. Rejects with its failure when `project` is given,
 *  with the refusal `open-on-another-system` when a person can say that its
 *  holder ended. */
export async function finishLeftProjects(userDataRoot: string, run: OwnedCommandRunner, project?: Pick<RecordedProject, "id" | "root">): Promise<void> {
  for (const left of unfinishedEnds(userDataRoot, project)) {
    try {
      await finish(userDataRoot, left, run)
    } catch (error) {
      // An open must not take what is left there for the data of its project.
      if (project !== undefined) throw error
      log.warn("the end of a project is not finished; the next start tries again", { left: left.name, error: errorMessage(error) })
    }
  }
}

async function finish(userDataRoot: string, left: LeftProject, run: OwnedCommandRunner, step: PlaceStep = () => {}): Promise<void> {
  const started = performance.now()
  const former = projectEntryDir(userDataRoot, left.name)
  const record = leftRecord(userDataRoot, left)
  // Asked before the lock, whose work is one step.
  const answer = left.into === undefined && left.store !== undefined && record !== undefined && directoryExists(left.root)
    ? await checkedFolder(userDataRoot, { ...record, root: left.root }, run)
    : undefined
  if (answer !== undefined && answer.tracked === undefined) throw new Error(`The data of the project in ${left.root} is not deleted yet: ${answer.doubt}.`)
  const lock = openExistingStateDirectory(stateInEntry(former))
  if (lock === undefined) return
  try {
    await withLockIn(lock, LEAVE_LOCK, () => {
      // Another process finished it while this one waited.
      if (!existsSync(join(former, "leave.json"))) return
      if (left.into === undefined) {
        step("folder")
        deleteFromFolder(left, new Set(answer?.tracked))
        step("settings")
        if (record !== undefined) {
          dropSettingsOfPath(userDataRoot, record)
          rmSync(projectWebTokenPath(userDataRoot, record.address.name), { force: true })
        }
      } else bringInto(userDataRoot, left, record, entryName(left.into), step)
      step("delete")
    }, undefined, { waitMs: OTHER_PROCESS_WAIT_MS })
  } finally {
    lock.close()
  }
  removeThroughSharing(former)
  log.info(left.into === undefined ? "the data of a project was deleted" : "a project joined another one", { left: left.name, ...(left.into === undefined ? {} : { projectId: left.into }), durationMs: durationMs(started) })
}

/** Deletes what the project had in its own folder. A folder or a store that is
 *  not the one that left is of a project that began there since, and stays with
 *  all that is beside it. What Git tracks stays. Throws while another process has the
 *  store that left open: a Flywheel that does not know the entries, such as an
 *  earlier release or one in a container, can open it after the entry left. */
function deleteFromFolder({ root, store }: LeaveNote, tracked: ReadonlySet<string>): void {
  const folder = projectStateDir(root)
  if (store === undefined || !directoryExists(folder)) return
  const left = store.split(BETWEEN_IDENTITIES)
  const isLater = (): boolean => !identitiesOf(folder).every((name) => left.includes(name))
  if (isLater()) return
  const generation = acquireProjectStateGeneration(openStateDirectory(folder))
  try {
    if (generation.otherOwnersLive || projectHolder(folder) !== undefined) throw new Error(`The data of the project that was in ${root} is not deleted yet, because another Flywheel process has the folder open. Close it there, then try again.`)
    // Another process had the store while this one waited for it.
    if (!isLater()) deleteUntracked(folder, tracked)
  } finally {
    generation.release()
  }
  try {
    rmdirSync(folder)
  } catch {
    // It holds what Git tracks, or a project that began there since.
  }
}

function deleteUntracked(folder: ProjectStateDir, tracked: ReadonlySet<string>): void {
  const gone = (path: string): void => {
    const full = join(folder, path)
    if (tracked.has(path)) return
    // A link goes alone, also one that took the place of a folder with tracked files. What it names is not the project's.
    if (!isFolder(full) || !holdsTracked(path, tracked)) return removeThroughSharing(full)
    for (const name of readdirSync(full)) gone(`${path}/${name}`)
  }
  // The store goes after the rest, because it says that the rest is the project's. The locks go last, because they keep others out.
  const turn = (name: string): number => isLock(name) ? 2 : name === EVENT_STORE_MEMBER ? 1 : 0
  for (const name of readdirSync(folder).sort((one, other) => turn(one) - turn(other))) gone(name)
}

/** The account's file has the settings of a project under its path until its
 *  entry has them. A displaced project shares its path with the project that has
 *  the folder now, and what is there counts for that one. */
function dropSettingsOfPath(userDataRoot: string, { root, displaced }: RecordedProject): void {
  if (displaced === undefined) dropProjectSettings({ userDataRoot }, root)
}

/** Brings the settings under the path of `project` into its entry when its data is there, because it gets another path. */
function takeSettingsOfPath(userDataRoot: string, { id, root, displaced }: RecordedProject): void {
  const place = { userDataRoot, projectRoot: root, entryDir: projectEntryDir(userDataRoot, id) }
  const look = new PlaceLook(place)
  if (displaced === undefined && look.entryHasStore && !look.settingsInEntry) takeSettings({ ...place, formerRoots: [] })
}

/** Brings the chats of the project that left into `into`, with every file that
 *  `into` lacks, and gives it the folder. A store that is still in the folder
 *  joins at the next open, as every second store does. */
function bringInto(userDataRoot: string, left: LeftProject, record: RecordedProject | undefined, into: ProjectId, step: PlaceStep): void {
  const target = recordedProject(userDataRoot, into)
  if (target === undefined) throw new Error(`The sessions of the project in ${left.root} are kept in ${projectEntryDir(userDataRoot, left.name)}, because the project that they join has no readable record.`)
  const entryDir = projectEntryDir(userDataRoot, into)
  const from = stateInEntry(projectEntryDir(userDataRoot, left.name))
  const to = stateInEntry(entryDir)
  const joins = holdsStoreFile(from)
  if (joins) {
    // Also into an entry without a store, because a store that is only brought still names the project that left.
    if (!holdsStoreFile(to)) startStore(to, CREATED_STATE_EPOCH)
    const stay = alone(to, () => {
      const unready = unreadableStore(to) ?? foldEventStore(from)
      if (unready !== undefined) return unready
      joinProjectData({ projectRoot: left.root, addressName: target.address.name, from, into: to, tracked: new Set(), restFollows: true, step })
      return undefined
    })
    if (stay !== undefined) throw new Error(`The sessions of the project in ${left.root} did not join yet: ${stay.detail}.`)
  }
  step("others")
  const stays = new Set(joins ? DATABASE_MEMBERS : [])
  for (const name of readdirSync(from)) {
    if (ENTRY_FILES.has(name) || stays.has(name) || isLock(name)) continue
    bring(from, to, name, new Set())
  }
  step("settings")
  // Under one path of both projects, the settings are those of the earlier one unless its entry has them.
  const keepsPath = target.root === record?.root && !new PlaceLook({ userDataRoot, projectRoot: target.root, entryDir }).settingsInEntry
  if (record !== undefined && !keepsPath) dropSettingsOfPath(userDataRoot, record)
  step("record")
  placeProject(userDataRoot, into, left.root)
  const folder = projectStateDir(left.root)
  // Such a stub sends a Flywheel that cannot reach the entries to an entry that is gone.
  if (stubIn(folder) !== undefined) putStubOverStore({ entryDir }, folder)
}
