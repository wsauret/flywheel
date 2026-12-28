/** Answers where the data of a project is now (ARCH-DIRECTORIES-040). Each
 *  answer comes from the disk alone and writes nothing, so a client, a command
 *  that only reads, and an open all get the same one. An open settles the place
 *  first: `settleProjectPlace` in `src/orchestration/app-service/place/`
 *  alone moves data. */

import { existsSync, readFileSync, statSync, type Stats } from "node:fs"
import { join } from "node:path"

import { asRecord } from "../guards/record.js"
import type { AccountDirectories, ProjectFolders, StartupDirectories } from "../platform/files/directory-authorities.js"
import { globalConfigFile, projectSettingsFile, resolveEventStoreDbFile } from "../platform/files/paths.js"
import { projectEntryDir, projectStateDir, stateInEntry, type ProjectEntryDir, type ProjectStateDir } from "../platform/files/project-state-directory.js"
import { errnoCode } from "../platform/files/system-error.js"
import { projectLookup, startedNew, type ProjectLookup, type RecordedProject } from "./project-records.js"

/** The two values of the account's setting for the data of its projects. */
export const PROJECT_DATA_PLACES = ["project-folder", "flywheel-folder"] as const
type ProjectDataPlace = (typeof PROJECT_DATA_PLACES)[number]
/** The key of that setting in the account's `flywheel.toml`. */
export const PROJECT_DATA_KEY = "project_data"

/** Says in an entry what a move still owes (`src/orchestration/app-service/place/`).
 *  While it is in an entry that holds no store, the data is between its two places. */
export const MOVE_NOTE = "move.json"

/** A store without a table has one page. So has the stub that a move leaves in the project's folder. */
const EMPTY_STORE_BYTES = 4_096

/** Which place the person chose, or undefined while no one chose. It reads the
 *  one key from the text, because a start asks before the config schema loads.
 *  A file that cannot be read states no choice. */
function chosenDataPlace(userDataRoot: string): ProjectDataPlace | undefined {
  let stated: unknown
  try {
    stated = asRecord(Bun.TOML.parse(readFileSync(globalConfigFile(userDataRoot), "utf8")))?.[PROJECT_DATA_KEY]
  } catch {
    return undefined
  }
  return PROJECT_DATA_PLACES.find((place) => place === stated)
}

/** The place that holds for the account's new projects: the one that the person
 *  chose, or without a choice the entries only when no earlier release used this
 *  account for a project. */
export function dataPlaceInForce(userDataRoot: string, chosen: ProjectDataPlace | undefined): ProjectDataPlace {
  return chosen ?? (startedNew(userDataRoot) ? "flywheel-folder" : "project-folder")
}

/** What is at `path`, or undefined where nothing is, also because a folder above it is gone or is a file now. */
function statsAt(path: string): Stats | undefined {
  try {
    return statSync(path)
  } catch (error) {
    const code = errnoCode(error)
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw error
  }
}

/** Whether a data folder holds a store with content. It looks at the sizes
 *  only: a process that opens and closes a store file by itself drops the locks
 *  that SQLite holds on that file in the same process. */
export function holdsStore(stateDir: ProjectStateDir): boolean {
  const bytes = (file: string): number => statsAt(file)?.size ?? 0
  const store = resolveEventStoreDbFile(stateDir)
  return bytes(store) > EMPTY_STORE_BYTES || bytes(`${store}-wal`) > 0
}

/** The disk of a folder, by its device number. A folder that is gone is on none. */
export type DeviceOf = (path: string) => number | undefined

/** What the place of a project's data follows from beside the disk. */
export type PlacedProject = Pick<RecordedProject, "id" | "root" | "checkedStore">

/** One look at the disk for the place of a project's data. It asks each thing
 *  when its answer first counts, and only once. Work on the data makes the
 *  look stale, so its caller takes another one afterwards. */
export class PlaceLook {
  readonly #userDataRoot: string
  readonly #projectRoot: string
  readonly #entryDir: ProjectEntryDir
  readonly #deviceOf: DeviceOf
  #entryHasStore?: boolean
  #projectHasStore?: boolean
  #moveUnfinished?: boolean
  #settingsInEntry?: boolean
  #choice?: { readonly place: ProjectDataPlace | undefined }
  #oneDisk?: boolean

  constructor(project: { readonly userDataRoot: string; readonly projectRoot: string; readonly entryDir: ProjectEntryDir }, deviceOf: DeviceOf = (path) => statsAt(path)?.dev) {
    this.#userDataRoot = project.userDataRoot
    this.#projectRoot = project.projectRoot
    this.#entryDir = project.entryDir
    this.#deviceOf = deviceOf
  }

  get entryHasStore(): boolean {
    return (this.#entryHasStore ??= existsSync(resolveEventStoreDbFile(stateInEntry(this.#entryDir))))
  }

  /** The project's own folder holds a store with content (`holdsStore`). */
  get projectHasStore(): boolean {
    return (this.#projectHasStore ??= holdsStore(projectStateDir(this.#projectRoot)))
  }

  get moveUnfinished(): boolean {
    return (this.#moveUnfinished ??= existsSync(join(this.#entryDir, MOVE_NOTE)))
  }

  get settingsInEntry(): boolean {
    return (this.#settingsInEntry ??= existsSync(projectSettingsFile(this.#entryDir)))
  }

  /** The person chose the Flywheel folder for the data of the projects. */
  get chosen(): boolean {
    return this.#place === "flywheel-folder"
  }

  /** A new project of this account starts in its entry (`dataPlaceInForce`). */
  get startsInEntry(): boolean {
    return dataPlaceInForce(this.#userDataRoot, this.#place) === "flywheel-folder"
  }

  /** The project's folder is on the disk of the user folder, as far as the device numbers say. */
  get oneDisk(): boolean {
    return (this.#oneDisk ??= this.#onOneDisk())
  }

  get #place(): ProjectDataPlace | undefined {
    return (this.#choice ??= { place: chosenDataPlace(this.#userDataRoot) }).place
  }

  #onOneDisk(): boolean {
    const disk = this.#deviceOf(this.#projectRoot)
    return disk !== undefined && disk === this.#deviceOf(this.#entryDir)
  }

  /** The folders of the project as they are on the disk. For a project without
   *  a store, the place where the next open starts one. A store in the
   *  project's folder that Git tracks counts as none. */
  folders(storeTracked: boolean): ProjectFolders {
    return {
      projectRoot: this.#projectRoot,
      stateDir: this.#stateDir(storeTracked),
      // Until the entry holds them, the settings are in the tables of the account's file, wherever the data is.
      ...(this.settingsInEntry ? { settingsDir: this.#entryDir } : {}),
    }
  }

  #stateDir(storeTracked: boolean): ProjectStateDir {
    const inEntry = stateInEntry(this.#entryDir)
    if (this.entryHasStore) return inEntry
    const inProject = projectStateDir(this.#projectRoot)
    // The account home as a project has its data among the account's own.
    if (inProject === this.#userDataRoot) return inProject
    // A checkout can replace a tracked store at any time, so the answer holds for the next file too until an open asks Git
    // again. A tracked stub has no content, and nobody may replace it either.
    if (storeTracked && existsSync(resolveEventStoreDbFile(inProject))) return inEntry
    if (this.projectHasStore) return inProject
    return this.moveUnfinished || (this.startsInEntry && this.oneDisk) ? inEntry : inProject
  }
}

/** The folders of the project as they are on the disk now (`PlaceLook.folders`). */
export function projectFolders(userDataRoot: string, { id, root: projectRoot, checkedStore }: PlacedProject): ProjectFolders {
  return new PlaceLook({ userDataRoot, projectRoot, entryDir: projectEntryDir(userDataRoot, id) }).folders(checkedStore?.tracked === true)
}

/** The folders of the project that the folder at the canonical `projectRoot` is.
 *  A folder that no record knows has its data in itself until it opens. */
export function foldersAt(userDataRoot: string, projectRoot: string, projects: Pick<ProjectLookup, "projectAt"> = projectLookup(userDataRoot)): ProjectFolders {
  const project = projects.projectAt(projectRoot)
  return project === undefined ? { projectRoot, stateDir: projectStateDir(projectRoot) } : projectFolders(userDataRoot, { ...project, root: projectRoot })
}

/** The directories of a project of this machine. Its sessions start at the
 *  project root, never at the starting directory of the process that asks. */
export function projectDirectories({ userDataRoot, accountHome }: AccountDirectories, project: PlacedProject): StartupDirectories {
  return { userDataRoot, accountHome, ...projectFolders(userDataRoot, project), executionCwd: project.root }
}
