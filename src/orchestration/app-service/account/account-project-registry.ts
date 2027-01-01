import { watch as watchDirectory } from "node:fs"
import { isDeepStrictEqual } from "node:util"

import { canonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js"
import type { AccountDirectories, ProjectFolders, StartupDirectories } from "../../../infra/platform/files/directory-authorities.js"
import { coalescedRuns } from "../../../infra/async/coalesced-runs.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { changeProject, ensureProjectsDir, entryName, isAtRecordedPath, isEntryName, locateProject, openProject, placeProject, ProjectFolderGoneError, projectRecordStamp, projectsDir, recordChanges, recordedProject, recordedProjects, recordForgottenProject, type ProjectId, type ProjectRecord, type RecordedProject } from "../../../infra/projects/project-records.js"
import { backfillProjectColors, changeListing, finishSharedListConversion, latestProjectUse, projectLastAttachedAt, projectListings, type ProjectListings } from "../../../infra/projects/project-listing.js"
import { isProjectColorSlot } from "../../../infra/projects/project-color.js"
import { holdsStore, projectDirectories, projectFolders } from "../../../infra/projects/project-place.js"
import { projectEntryDir, projectStateDir, stateInEntry } from "../../../infra/platform/files/project-state-directory.js"
import { asAsyncEventReadSurface, type InFlightRecord } from "../../../infra/substrate/store/event-store-types.js"
import { accountEventStoreDbFile } from "../../../infra/platform/files/paths.js"
import { createRuntimeEventStore } from "../../../infra/substrate/store/sqlite-event-store.js"
import type { ProfileStateStore } from "../executor/execution/module-service-host.js"
import { type FormerList, type FormerProject, formerListTaken, formerProjects, newcomersAtFormerPorts, newsOfFormerProjects, recordFormerListTaken } from "./former-projects.js"

const HANDOFF_IN_FLIGHT_KIND = "account.replacement_handoff"
const RELEASE_IN_FLIGHT_KIND = "account.project_release"
const MODULE_DEADLINE_KIND = "account.module_deadline"
const CAPACITY_WAKE_IN_FLIGHT_KIND = "account.project_wake"
/** The wakes that releases up to v0.1.7 keep, by the project's path. */
const FORMER_WAKE_IN_FLIGHT_KIND = "account.capacity_wake"
/** The time of each former wake that this release took. */
const TAKEN_WAKE_IN_FLIGHT_KIND = "account.capacity_wake_taken"
/** A client that reconnects this soon after the project's last recorded use
 *  goes on with that use. */
const SAME_USE_MS = 60_000
/** One write of a record gives several events of the watched directory. */
const RELOAD_DELAY_MS = 25
/** The floor under the watch of the records. A loaded Mac was seen to deliver
 *  the events of a directory ten seconds late, and every reader answers from
 *  the records in memory. With no missing folders a quiet period costs one `stat`. */
const REVALIDATE_MS = 1_000
/** Bound synchronous path checks even when a whole disk is missing. */
const FOLDERS_PER_CHECK = 32

const log = Log.create({ service: "account-project-registry" })

/** What a build before 2026-12-21 left its successor at a planned
 *  replacement: the projects that the successor opens again, and those that
 *  the phone held awake. Its predecessor rewrites it until it has closed
 *  each project. Compatibility: last written by v0.1.7. */
export interface ReleasedHandoff {
  readonly handoffId: string
  readonly predecessorPid: number
  readonly projectRoots: readonly string[]
  readonly phoneAwakeRoots: readonly string[]
}

/** A project that the lists show. */
export interface AccountProject extends Pick<RecordedProject, "id" | "label" | "address" | "stay" | "colorSlot"> {
  /** Where the project's folder is. */
  readonly projectRoot: string
  /** When a client last attached to the project. The newest one names the
   *  project that a terminal opens from the account home (PI-INTERACTION-069). */
  readonly lastAttachedAt: number
}

export interface FoundProject {
  readonly project: RecordedProject
  readonly folderGone: boolean
  readonly lastAttachedAt?: number
}

/** The account service's view of the project records, which are the one list
 *  of known projects (ARCH-DIRECTORIES-004). It holds the records in memory and
 *  advances them by the changes that it and every other process make, so no
 *  reader opens a file. */
export interface AccountProjectRegistry {
  /** The projects that the lists show: each that a client opened, that no
   *  person forgot since, and whose folder is there. A folder that got another
   *  name in its own directory is found again. The answer writes nothing: the
   *  record takes the new path right after, and then the watchers are told. */
  list(): readonly AccountProject[]
  /** The project `id` while the lists show it. */
  read(id: ProjectId): AccountProject | undefined
  /** Cached membership, independent of whether the folder is present. */
  listedIn(id: ProjectId, lane: ServeLane): boolean
  /** Every project that has an entry, listed or not. */
  ids(): readonly ProjectId[]
  /** The project `id`, listed or not, with its folder where it is now, or
   *  where it was last when it is gone. Undefined for a project that ended. */
  find(id: ProjectId): FoundProject | undefined
  /** The record of a project that has an entry, listed or not. */
  entry(id: ProjectId): RecordedProject
  /** Which project the folder at `projectRoot` is. The first open of a folder
   *  makes its entry, which no list shows before `register`. Throws
   *  `ProjectFolderGoneError` where no folder is. */
  open(projectRoot: string): RecordedProject
  /** The project with its folder where it is now. Throws
   *  `ProjectFolderGoneError` when the folder is gone, so no open makes it
   *  again. */
  present(id: ProjectId): RecordedProject
  /** The folders of the project as the disk says them now. When its folder is
   *  gone, its data is in its entry alone, because the old path can be another
   *  project's now. Opens no record and writes nothing. */
  folders(id: ProjectId): ProjectFolders
  /** The directories of the project, where its folder and its data are now.
   *  Throws as `present` does. */
  directories(id: ProjectId): StartupDirectories
  /** Whether the project's folder is at `projectRoot`, or was there before it was gone. */
  isAt(id: ProjectId, projectRoot: string): boolean
  /** Lists the project at `projectRoot` under `label`, as one used now. */
  record(input: { readonly projectRoot: string; readonly label: string; readonly lastAttachedAt?: number }): AccountProject
  /** List a deliberate open in this lane. Keep the last use if already listed. */
  register(id: ProjectId): void
  /** Records that a client attached to the project. Writes nothing within a
   *  minute of the last recorded use, and nothing for a project that no list
   *  shows: a project that was forgotten while it is open stays forgotten
   *  until it opens again. */
  recordUse(id: ProjectId): void
  /** Saves a preset without opening the project. Throws for an invalid preset or unlisted project. */
  setProjectColor(id: ProjectId, slot: number): void
  /** Remove the project only from this lane until a person opens it here again. */
  forget(id: ProjectId): void
  /** Records that the folder of `id` is not that of the earlier project `other` (PI-INTERACTION-256). */
  decline(id: ProjectId, other: ProjectId): void
  /** Records that a person said that the Flywheel ended whose chats wait to join `id`, for the lists to say. */
  joinsLater(id: ProjectId): void
  /** Makes the folder at `projectRoot` the folder of `id` (`placeProject`). */
  place(id: ProjectId, projectRoot: string): void
  /** Takes over what the records of these projects say now, for a caller that
   *  cannot wait for the watch. */
  reload(ids: readonly ProjectId[]): void
  /** Tells the listener when a record changes or a missing folder returns to its recorded path. */
  watch(listener: (id: ProjectId) => void): () => void
  /** Snapshot of release rows for a lane, with raw tokens for conditional writes. */
  readProjectReleases(lane: ServeLane): readonly InFlightRecord[]
  /** Update metadata without changing release state. False for another lane, state, version or stale token. */
  swapProjectRelease(lane: ServeLane, row: InFlightRecord, payload: InFlightRecord["payload"]): Promise<boolean>
  /** The account store, which keeps the state of auth profiles for every
   *  project this account serves (ARCH-RUNTIME-052). It lives as long as
   *  the registry. */
  readonly profileStore: ProfileStateStore
  dispose(): Promise<void>
}

/** The handoff rows of builds before 2026-12-21, which nothing writes any
 *  more. Compatibility: last written by v0.1.7. */
export interface ReleasedHandoffStore {
  /** The rows of `lane`. One that this release cannot read is reported and
   *  left in place. */
  releasedHandoffs(lane: ServeLane): readonly ReleasedHandoff[]
  retireReleasedHandoff(lane: ServeLane, handoffId: string): Promise<void>
}

/** The time the account opens a project to continue its capacity waits
 *  (ARCH-SESSIONS-039): the earliest continue time its executor last
 *  reported. In-flight state, not history: rewritten at each report and
 *  retired when the project reports none. */
interface CapacityWake {
  readonly project: ProjectId
  readonly at: number
}

/** Only the serving process reads and writes its lane's capacity and module deadlines. */
export interface CapacityWakeStore {
  /** The wakes the lane holds, with those that a release up to v0.1.7 left
   *  since the last call. A row of a shape this release cannot read is reported
   *  and left in place. */
  capacityWakes(lane: ServeLane): Promise<readonly CapacityWake[]>
  /** Each module reports its own deadline, independent of capacity. */
  moduleDeadlines(lane: ServeLane): readonly (CapacityWake & { readonly source: string })[]
  recordModuleDeadline(lane: ServeLane, project: ProjectId, source: string, at: number | null): Promise<void>
  /** Records the project's wake, or retires it for null. */
  recordCapacityWake(lane: ServeLane, project: ProjectId, at: number | null): Promise<void>
}

/** One release decision per lane and project. No row means normal admission. */
export interface ProjectReleaseStore {
  /** Only a predecessor can change a row behind this service. Refresh
   *  across the claim that waits for it or a person's direct request. */
  read(id: ProjectId, refresh?: boolean): "waiting" | "released" | "unreadable" | undefined
  write(id: ProjectId, state: "waiting" | "released" | undefined, stopTracking?: boolean): Promise<void>
  /** Only this registry's own lane can remove a listing after a confirmed release. */
  readonly removals?: { readonly pending: ReadonlySet<ProjectId>; forget(id: ProjectId): void } | undefined
}

/** Unknown records must not let a redial claim a project. */
export function releaseBlocksWake(state: ReturnType<ProjectReleaseStore["read"]>): boolean {
  return state === "released" || state === "unreadable"
}

export interface AccountReleaseStore {
  projectReleases(lane: ServeLane): ProjectReleaseStore
}

interface AccountProjectRegistryOptions extends AccountDirectories {
  readonly lane?: ServeLane
  readonly now?: () => number
  /** How often the changes of the records are read without a report of the watch. Default: `REVALIDATE_MS`. */
  readonly revalidateMs?: number
}

export function createAccountProjectRegistry(options: AccountProjectRegistryOptions): AccountProjectRegistry & ReleasedHandoffStore & CapacityWakeStore & AccountReleaseStore {
  const { userDataRoot, lane: currentLane = "installed" } = options
  const now = options.now ?? Date.now
  const dbFile = accountEventStoreDbFile(userDataRoot)
  // The open makes what the store lacks: another process can be making the store of a new account now, and such a start can have been cut.
  const store = createRuntimeEventStore(dbFile)
  let formerList: FormerList | undefined
  try {
    formerList = formerListTaken(userDataRoot) ? undefined : formerProjects(store)
  } catch (error) {
    // A list that cannot be read stops the start.
    void store.close()
    throw error
  }
  const watchers = new Set<(id: ProjectId) => void>()
  const projects = new Map<ProjectId, RecordedProject>()
  // Where the folder of each project is that is not at its recorded path, or undefined for one that is gone.
  // Looked for once: a project leaves when its record changes or its folder is back.
  const located = new Map<ProjectId, RecordedProject | undefined>()
  let disposed = false

  // Entry creation itself can fail before the project has an id.
  const pendingFormer = new Map<string, FormerProject>()
  const listings = new Map<ProjectId, ProjectListings>()
  const hold = (id: ProjectId, project: RecordedProject | undefined, times = project && projectListings(userDataRoot, project, !pendingFormer.has(project.address.name))): void => {
    if (isDeepStrictEqual(projects.get(id), project) && isDeepStrictEqual(listings.get(id), times)) return
    located.delete(id)
    if (project === undefined || times === undefined) {
      projects.delete(id)
      listings.delete(id)
    } else {
      projects.set(id, project)
      listings.set(id, times)
    }
    for (const watcher of watchers) watcher(id)
  }

  const reload = (id: ProjectId): void => { hold(id, recordedProject(userDataRoot, id)) }

  const change = (id: ProjectId, next: (project: ProjectRecord) => ProjectRecord): void => { hold(id, changeProject(userDataRoot, id, next)) }

  /** Takes over the record of an open, which also changes the record of a project that lost its path to it. */
  const opened = (project: RecordedProject): RecordedProject => {
    hold(project.id, project)
    for (const other of projects.values()) if (other.id !== project.id && other.root === project.root && other.displaced === undefined) reload(other.id)
    return project
  }

  ensureProjectsDir(userDataRoot)
  // The watch starts before the first read, so no change falls between the two.
  const touched = new Set<ProjectId>()
  let reloading: ReturnType<typeof setTimeout> | undefined
  const recordWatcher = watchDirectory(projectsDir(userDataRoot), (_event, name) => {
    // An entry that a person removes by hand names no change.
    if (name !== null && isEntryName(name)) touched.add(entryName(name))
    reloading ??= setTimeout(() => {
      reloading = undefined
      void takeChanges()
    }, RELOAD_DELAY_MS)
    reloading.unref?.()
  })
  recordWatcher.on("error", (error) => { log.warn("the watch of the project records ended; a change by another process shows within a second", { error: errorMessage(error) }) })
  recordWatcher.unref()
  const changesSince = recordChanges(userDataRoot)
  let readable = true
  const takeChanges = coalescedRuns(async () => {
    try {
      const ids = await changesSince()
      readable = true
      if (disposed) return
      for (const id of new Set([...touched, ...ids])) reload(id)
      touched.clear()
    } catch (error) {
      if (readable && !disposed) log.warn("the changes of the project records could not be read; the lists keep what they show", { error: errorMessage(error) })
      readable = false
    }
  })
  let checkingFolders = located.entries()
  const revalidation = setInterval(() => {
    void takeChanges()
    // A missing project has no feed source left to check its folder.
    if (!watchers.size || !located.size) return
    for (let count = 0; count < FOLDERS_PER_CHECK; count++) {
      const next = checkingFolders.next()
      if (next.done) {
        checkingFolders = located.entries()
        break
      }
      const [id, there] = next.value
      if (there === undefined) present(entry(id))
    }
  }, options.revalidateMs ?? REVALIDATE_MS)
  revalidation.unref()
  try {
    if (formerList !== undefined) takeFormerProjects(formerList)
    const skipped: string[] = []
    const records = recordedProjects(userDataRoot, (id) => {
      const stamp = projectRecordStamp(userDataRoot, id)
      if (stamp !== undefined) skipped.push(stamp)
    })
    for (const project of records) hold(project.id, project)
    if (pendingFormer.size === 0) finishSharedListConversion(userDataRoot, skipped)
  } catch (error) {
    clearInterval(revalidation)
    recordWatcher.close()
    void store.close()
    throw error
  }
  let backfillFailed = false
  function needsColor(project: RecordedProject): boolean {
    const times = listings.get(project.id)
    return !backfillFailed && project.colorSlot === undefined && times !== undefined && latestProjectUse(times) !== undefined
  }
  if (projects.values().some(needsColor)) backfillColors()

  function backfillColors(): void {
    try {
      for (const project of backfillProjectColors(userDataRoot)) hold(project.id, project)
    } catch (error) {
      backfillFailed = true
      log.warn("project colors could not be saved; the next start tries again", { kind: error instanceof Error ? error.name : "unknown" })
    }
  }

  /** Gives each project that an earlier release listed its entry, with the
   *  addresses that it had there. One that a person removed there gets an entry
   *  that no list shows, when its folder holds sessions, so that it can be
   *  opened again. Once every one of them has it, the records are the one list,
   *  and no start reads the earlier one again.
   *  Compatibility: last written by v0.1.7. */
  function takeFormerProjects({ known: list, forgotten }: FormerList): void {
    const recorded = list.length + forgotten.length === 0 ? [] : recordedProjects(userDataRoot)
    const news = newsOfFormerProjects(list, recorded)
    for (const { id, address } of newcomersAtFormerPorts(news, recorded)) changeProject(userDataRoot, id, (record) => ({ ...record, address }))
    let taken = 0
    let failed = 0
    const take = (projectRoot: string, record: () => boolean): void => {
      try {
        if (record()) taken += 1
      } catch (error) {
        failed += 1
        log.warn("a project of an earlier release has no entry yet; the next start tries again", { projectRoot, error: errorMessage(error) })
      }
    }
    for (const { former, recorded: known, change: said } of news) {
      pendingFormer.set(former.root, former)
      take(former.root, () => {
        const target = known ?? openProject(userDataRoot, former.root)
        changeProject(userDataRoot, target.id, (record) => ({ ...record, ...said }))
        return pendingFormer.delete(former.root)
      })
    }
    // Last, so that each takes a port that no former page has.
    for (const project of forgotten) take(project.root, () => holdsStore(projectStateDir(project.root)) && recordForgottenProject(userDataRoot, project) !== undefined)
    if (failed === 0) recordFormerListTaken(userDataRoot)
    if (taken > 0) log.info("projects that an earlier release knew have entries", { projects: taken })
  }

  /** The project with its folder where it is now, or undefined while the folder is gone. */
  function present(project: RecordedProject): RecordedProject | undefined {
    const { id } = project
    if (isAtRecordedPath(project)) {
      const returned = located.delete(id)
      if (returned || needsColor(project)) {
        // Finish the read first. A legacy folder absent at startup missed the
        // ordered backfill. Saving its color also notifies the watchers.
        queueMicrotask(() => {
          const current = projects.get(id)
          if (disposed || !current) return
          if (needsColor(current)) backfillColors()
          if (returned && projects.get(id) === project) for (const watcher of watchers) watcher(id)
        })
      }
      return project
    }
    if (located.has(id)) return located.get(id)
    const there = locateProject(project, projects.values())
    located.set(id, there)
    if (there === undefined) log.info("the folder of a project is gone, so the lists leave the project out; its entry stays", { projectId: id, projectRoot: project.root })
    // A reader asked, so the record changes, and the watchers are told, only after its answer.
    else queueMicrotask(() => { recordPlace(there) })
    return there
  }

  function recordPlace({ id, root }: RecordedProject): void {
    if (disposed) return
    try {
      opened(openProject(userDataRoot, root))
    } catch (error) {
      log.warn("the new path of a project's folder could not be recorded; its next open tries again", { projectId: id, projectRoot: root, error: errorMessage(error) })
    }
  }

  function listed(project: RecordedProject | undefined): AccountProject | undefined {
    if (project === undefined) return undefined
    const lastAttachedAt = listings.get(project.id)?.[currentLane]
    if (lastAttachedAt === undefined) return undefined
    const there = present(project)
    if (there === undefined) return undefined
    const { id, root, label, address, stay, colorSlot } = there
    return { id, projectRoot: root, label, address, lastAttachedAt, ...(colorSlot === undefined ? {} : { colorSlot }), ...(stay === undefined ? {} : { stay }) }
  }

  function entry(id: ProjectId): RecordedProject {
    const project = projects.get(id)
    if (project === undefined) throw new Error(`No project has the entry ${id}`)
    return project
  }

  function openPresent(id: ProjectId): RecordedProject {
    const project = entry(id)
    const there = locateProject(project, projects.values())
    if (there === undefined) throw new ProjectFolderGoneError(project.root)
    return opened(openProject(userDataRoot, there.root))
  }

  const update = (project: RecordedProject, next: (last: number | undefined) => number | undefined): void => {
    // Seed both lanes from the former use even if the identity write still has to wait for restart.
    const former = pendingFormer.get(project.address.name)
    const pending = former && newsOfFormerProjects([former], [project])[0]
    const seed = pending ? { ...project, lastAttachedAt: pending.change.lastAttachedAt } : project
    const times = changeListing(userDataRoot, seed, currentLane, next)
    // Only the first listing can also assign a preset. Publish both changes together.
    const assigned = project.colorSlot === undefined && times[currentLane] !== undefined
    hold(project.id, assigned ? recordedProject(userDataRoot, project.id) : project, times)
    if (former) pendingFormer.delete(former.root)
  }

  function forget(id: ProjectId): void {
    const project = projects.get(id)
    if (project) update(project, () => undefined)
  }

  return {
    list: () => [...projects.values()].toSorted((left, right) => left.id < right.id ? -1 : 1).flatMap((project) => listed(project) ?? []),
    read: (id) => listed(projects.get(id)),
    listedIn: (id, target) => listings.get(id)?.[target] !== undefined,
    ids: () => [...projects.keys()],
    find(id) {
      const project = projects.get(id)
      const there = project && present(project)
      const lastAttachedAt = listings.get(id)?.[currentLane]
      return project && { project: there ?? project, folderGone: there === undefined, ...(lastAttachedAt === undefined ? {} : { lastAttachedAt }) }
    },
    entry,
    open: (projectRoot) => opened(openProject(userDataRoot, canonicalPathWithMissingTail(projectRoot))),
    present: openPresent,
    folders(id) {
      const project = entry(id)
      const there = present(project)
      if (there !== undefined) return projectFolders(userDataRoot, there)
      return { ...projectFolders(userDataRoot, project), stateDir: stateInEntry(projectEntryDir(userDataRoot, id)) }
    },
    directories: (id) => projectDirectories(options, openPresent(id)),
    isAt(id, projectRoot) {
      const project = projects.get(id)
      return project !== undefined && (present(project) ?? project).root === projectRoot
    },
    record({ projectRoot, label, lastAttachedAt }) {
      const { id } = opened(openProject(userDataRoot, canonicalPathWithMissingTail(projectRoot)))
      const named = changeProject(userDataRoot, id, (record) => ({ ...record, label }))
      if (!named) throw new Error(`The project could not be recorded: ${projectRoot}`)
      update(named, (last) => Math.max(lastAttachedAt ?? now(), last ?? 0))
      const project = listed(projects.get(id))
      if (project === undefined) throw new Error(`The project could not be recorded: ${projectRoot}`)
      return project
    },
    register(id) {
      update(entry(id), (last) => last ?? now())
    },
    recordUse(id) {
      const last = listings.get(id)?.[currentLane]
      if (last === undefined) return
      const at = now()
      if (at - last >= SAME_USE_MS) update(entry(id), (current) => current !== undefined && at - current >= SAME_USE_MS ? at : current)
    },
    setProjectColor(id, slot) {
      if (!isProjectColorSlot(slot)) throw new Error("Invalid project color.")
      if (!listed(projects.get(id))) throw new Error("Unknown project.")
      const next = changeProject(userDataRoot, id, (record) => {
        const project = { ...record, id }
        if (projectLastAttachedAt(userDataRoot, project, currentLane) === undefined || !locateProject(project, projects.values())) throw new Error("Unknown project.")
        return { ...record, colorSlot: slot }
      })
      hold(id, next)
      if (!next) throw new Error("Unknown project.")
    },
    forget,
    decline(id, other) { change(id, (project) => ({ ...project, notProjects: [...(project.notProjects ?? []), other] })) },
    joinsLater(id) { change(id, ({ stay, ...project }) => stay?.waiting === undefined ? { ...project, ...(stay === undefined ? {} : { stay }) } : { ...project, stay: { ...stay, waiting: { ...stay.waiting, ended: true } } }) },
    place(id, projectRoot) { opened(placeProject(userDataRoot, id, projectRoot)) },
    reload(ids) { for (const id of ids) reload(id) },
    profileStore: { dbFile, reader: asAsyncEventReadSurface(store), writer: store, onStored: store.onStored },
    watch(listener) {
      watchers.add(listener)
      return () => { watchers.delete(listener) }
    },
    readProjectReleases(lane) {
      return store.readInFlight(laneScope(lane), RELEASE_IN_FLIGHT_KIND).map((row) => ({ ...row, lane }))
    },
    async swapProjectRelease(lane, row, payload) {
      if (!("lane" in row) || row.lane !== lane || row.kind !== RELEASE_IN_FLIGHT_KIND) return false
      if (row.payload.version !== 1 || row.payload.state !== "released" || payload.version !== 1 || payload.state !== "released") return false
      return store.swapInFlight(laneScope(lane), RELEASE_IN_FLIGHT_KIND, row.key, row.raw, payload)
    },
    projectReleases(lane) {
      const scope = laneScope(lane)
      // The hub reads every project. Load once, then advance on each write.
      const records = new Map<ProjectId, "waiting" | "released" | "unreadable">()
      const pending = new Set<ProjectId>()
      function remember(id: ProjectId, state: "waiting" | "released" | "unreadable" | undefined, stopTracking = false): void {
        if (state) records.set(id, state)
        else records.delete(id)
        // A completed removal keeps the release fence until a deliberate open.
        if (stopTracking && (state === "waiting" || listings.get(id)?.[lane] !== undefined)) pending.add(id)
        else pending.delete(id)
      }
      function take({ key, payload: { version, state, stopTracking } }: InFlightRecord): void {
        const id = entryName(key)
        if (version === 1 && (state === "waiting" || state === "released") && (stopTracking === undefined || stopTracking === true)) {
          remember(id, state, stopTracking)
        } else {
          if (records.get(id) !== "unreadable") log.warn("the project's release record cannot be read", { lane, projectId: id })
          remember(id, "unreadable")
        }
      }
      for (const row of store.readInFlight(scope, RELEASE_IN_FLIGHT_KIND)) take(row)
      return {
        removals: lane === currentLane ? {
          pending,
          forget(id) {
            forget(id)
            pending.delete(id)
          },
        } : undefined,
        read(id, refresh) {
          if (refresh) {
            const row = store.readInFlight(scope, RELEASE_IN_FLIGHT_KIND, id).find(({ key }) => key === id)
            if (row) take(row)
            else remember(id, undefined)
          }
          return records.get(id)
        },
        async write(id, state, stopTracking) {
          if (state === undefined) await store.dropInFlight(scope, RELEASE_IN_FLIGHT_KIND, id)
          else await store.putInFlight(scope, RELEASE_IN_FLIGHT_KIND, id, { version: 1, state, ...(stopTracking ? { stopTracking } : {}) })
          remember(id, state, stopTracking)
        },
      }
    },
    releasedHandoffs(lane) {
      return store.readInFlight(laneScope(lane), HANDOFF_IN_FLIGHT_KIND).flatMap((row) => {
        const handoff = decodeReleasedHandoff(row)
        if (handoff === undefined) log.warn("replacement handoff row has a shape this release cannot read; it is left in place", { lane, key: row.key, version: String(row.payload.version) })
        return handoff ?? []
      })
    },
    async retireReleasedHandoff(lane, handoffId) {
      await store.dropInFlight(laneScope(lane), HANDOFF_IN_FLIGHT_KIND, handoffId)
    },
    async capacityWakes(lane) {
      await takeFormerWakes(lane)
      return store.readInFlight(laneScope(lane), CAPACITY_WAKE_IN_FLIGHT_KIND).flatMap((row) => {
        const at = wakeTime(row)
        const project = projects.get(entryName(row.key))
        if (at !== undefined && project !== undefined) return [{ project: project.id, at }]
        log.warn("a capacity wake row names no project or has a shape this release cannot read; it is left in place", { lane, key: row.key, version: String(row.payload.version) })
        return []
      })
    },
    moduleDeadlines(lane) {
      return store.readInFlight(laneScope(lane), MODULE_DEADLINE_KIND).flatMap(({ key, payload }) => {
        const { version, project, source, at } = payload
        if (version === 1 && typeof project === "string" && projects.has(entryName(project))
          && typeof source === "string" && source && key === JSON.stringify([project, source])
          && typeof at === "number" && Number.isSafeInteger(at) && at >= 0) {
          return [{ project: entryName(project), source, at }]
        }
        log.warn("an unreadable project deadline was left in place", { lane, version: String(version) })
        return []
      })
    },
    async recordModuleDeadline(lane, project, source, at) {
      const key = JSON.stringify([project, source])
      if (at === null) await store.dropInFlight(laneScope(lane), MODULE_DEADLINE_KIND, key)
      else await store.putInFlight(laneScope(lane), MODULE_DEADLINE_KIND, key, { version: 1, project, source, at })
    },
    async recordCapacityWake(lane, project, at) {
      if (at === null) await store.dropInFlight(laneScope(lane), CAPACITY_WAKE_IN_FLIGHT_KIND, project)
      else await store.putInFlight(laneScope(lane), CAPACITY_WAKE_IN_FLIGHT_KIND, project, { version: 1, at })
    },
    async dispose() {
      disposed = true
      watchers.clear()
      clearTimeout(reloading)
      clearInterval(revalidation)
      recordWatcher.close()
      await store.close()
    },
  }

  /** Takes each wake that a release up to v0.1.7 recorded and that this one
   *  has not taken yet. The former row stays, so that such a release finds it
   *  when it starts again.
   *  Compatibility: last written by v0.1.7. */
  async function takeFormerWakes(lane: ServeLane): Promise<void> {
    const scope = laneScope(lane)
    const taken = new Map(store.readInFlight(scope, TAKEN_WAKE_IN_FLIGHT_KIND).map((row) => [row.key, wakeTime(row)]))
    for (const row of store.readInFlight(scope, FORMER_WAKE_IN_FLIGHT_KIND)) {
      const at = wakeTime(row)
      if (at === undefined) {
        log.warn("capacity wake row has a shape this release cannot read; it is left in place", { lane, key: row.key, version: String(row.payload.version) })
        continue
      }
      const project = [...projects.values()].find((candidate) => candidate.address.name === row.key)
      if (project === undefined || taken.get(row.key) === at) continue
      await store.putInFlight(scope, CAPACITY_WAKE_IN_FLIGHT_KIND, project.id, { version: 1, at })
      await store.putInFlight(scope, TAKEN_WAKE_IN_FLIGHT_KIND, row.key, { version: 1, at })
    }
  }
}

/** The time that a wake row of either shape holds. */
function wakeTime({ key, payload }: InFlightRecord): number | undefined {
  const { version, at, projectRoot = key, ...unknown } = payload
  return version === 1 && projectRoot === key && Object.keys(unknown).length === 0 && typeof at === "number" && Number.isSafeInteger(at) ? at : undefined
}

/** Each lane keeps its own capacity wakes: a service reads only what a
 *  service of its own lane left. */
function laneScope(lane: ServeLane): string {
  return `serve:${lane}`
}

/** Only a recognized release shape can be converted and retired (ARCH-RUNTIME-034). */
function decodeReleasedHandoff({ key, payload }: InFlightRecord): ReleasedHandoff | undefined {
  const { version, handoffId, predecessorPid, requestedAt } = payload
  if (
    version !== 2
    || Object.keys(payload).sort().join(",") !== "handoffId,phoneAwakeRoots,predecessorPid,projectRoots,requestedAt,version"
    || handoffId !== key
    || typeof requestedAt !== "number"
    || typeof predecessorPid !== "number"
    || !Number.isSafeInteger(predecessorPid)
    || predecessorPid <= 0
  ) return undefined
  const projectRoots = projectRootList(payload.projectRoots)
  const phoneAwakeRoots = projectRootList(payload.phoneAwakeRoots)
  if (projectRoots === undefined || phoneAwakeRoots === undefined) return undefined
  return { handoffId, predecessorPid, projectRoots, phoneAwakeRoots }
}

function projectRootList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const roots = value.filter((root): root is string => typeof root === "string" && root.length > 0)
  return roots.length === value.length ? roots : undefined
}
