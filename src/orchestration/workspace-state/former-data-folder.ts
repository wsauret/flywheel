/** What a path in a former data folder of a project means once the project's
 *  data is in another place (ARCH-DIRECTORIES-040). Sessions that are older than
 *  a move of the data, or than a new name of the project's folder, name such paths. */

import { existsSync } from "node:fs"
import { exists } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import type { AccountDirectories, ProjectDirectories, ProjectFolders } from "../../infra/platform/files/directory-authorities.js"
import { PROJECT_SETTINGS_FILE } from "../../infra/platform/files/paths.js"
import { FLYWHEEL_DIR_NAME, projectStateDir, type ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import { PROJECT_LISTS } from "../../infra/projects/project-listing.js"
import { MOVE_NOTE } from "../../infra/projects/project-place.js"
import { entryName, projectsDir, recordedProject } from "../../infra/projects/project-records.js"
import { EVENT_STORE_MEMBER } from "./store-files.js"

/** What an entry holds of its project alone. Another project never gets it. The last name is that of the store until a
 *  move ends. */
export const ENTRY_FILES: ReadonlySet<string> = new Set(["project.json", PROJECT_LISTS, "leave.json", MOVE_NOTE, PROJECT_SETTINGS_FILE, `${EVENT_STORE_MEMBER}.part`])

/** Holds, in an entry, what had the name of one of `ENTRY_FILES` in the project's folder, and what had this name there.
 *  Nothing reads it: a repository could name another project, or bring settings, with such a file
 *  (PI-INTERACTION-280). */
export const KEPT_FILES = "kept-files"

/** Whether a move brings what has this name at the top of the project's folder into `KEPT_FILES`. The name alone
 *  decides, so an old path leads to the same place. A disk that ignores case takes `Settings.toml` for the entry's own
 *  file. */
export const isKeptApart = (name: string): boolean => ENTRY_FILES.has(name.toLowerCase()) || name.toLowerCase() === KEPT_FILES

/** Whether a path in an entry, with `/`, is the settings file that the project's folder had before a move. It can hold
 *  keys, as the settings in force can. */
export const isKeptSettings = (path: string): boolean => path.toLowerCase() === `${KEPT_FILES}/${PROJECT_SETTINGS_FILE}`

/** The folders of a project, with the account data root where the caller has it. */
type DataPlace = Pick<ProjectFolders, "projectRoot" | "stateDir"> & Partial<Pick<AccountDirectories, "userDataRoot">>

const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder + sep)

/** The first root of each project that this process runs, by its data folder. A
 *  project's first root never changes, so an entry needs no removal. */
const firstRoots = new Map<ProjectStateDir, string>()

/** States where the project had its folder first, which the composition of a
 *  project calls once. `addressName` is the name in the project's record
 *  (`ProjectAddress`), which is no path when another project had that path. A
 *  composition that was not told it reads the one record that is beside the
 *  data. A data folder that a run named for itself has no record, and no other
 *  is looked for. */
export function stateFirstRoot({ stateDir, userDataRoot }: Pick<ProjectDirectories, "stateDir" | "userDataRoot">, addressName?: string): void {
  const name = addressName ?? (dirname(stateDir) === projectsDir(userDataRoot) ? recordedProject(userDataRoot, entryName(basename(stateDir)))?.address.name : undefined)
  if (name !== undefined && isAbsolute(name)) keepFirstRoot(stateDir, name)
}

/** States the first root of the project whose data is in `stateDir`, as `firstRootNow` answered it on the project's
 *  computer. Null: no path there means the project's data. */
export function keepFirstRoot(stateDir: ProjectStateDir, root: string | null): void {
  if (root === null) firstRoots.delete(stateDir)
  else firstRoots.set(stateDir, root)
}

/** The data folder that a project had at `root`, or undefined when its data is there. The folder of the account home is
 *  the account's own, which holds the data of every project. */
function formerDirAt(root: string, { stateDir, userDataRoot }: DataPlace): ProjectStateDir | undefined {
  const folder = projectStateDir(root)
  return folder === userDataRoot || within(stateDir, folder) ? undefined : folder
}

/** The `.flywheel` folder at the root of a project whose data is in another
 *  place, or undefined for a project whose data is there. */
export const formerDataDir = (place: DataPlace): ProjectStateDir | undefined => formerDirAt(place.projectRoot, place)

/** The data folder at the first root of a project that has another root now. */
function firstDataDir(place: DataPlace): ProjectStateDir | undefined {
  const root = firstRoots.get(place.stateDir)
  return root === undefined || root === place.projectRoot ? undefined : formerDirAt(root, place)
}

/** The first root of a project for a process on another computer, which has no record of the project and cannot see
 *  what this computer has at that root. Null while something else has the data folder there. Undefined for a project
 *  that is where it was first. */
export async function firstRootNow(place: DataPlace): Promise<string | null | undefined> {
  const folder = firstDataDir(place)
  return folder === undefined ? undefined : await exists(folder) ? null : dirname(folder)
}

export interface MovedDataPath {
  /** The place in the data folder now. */
  readonly path: string
  /** While this exists, the written path means what it says. It is the path itself. At the first root it is the whole
   *  data folder, because a folder that is there again belongs to something else. */
  readonly unless: string
}

/** The place in the data folder of what the absolute `path` named in a former
 *  one, or undefined for a path that means what it says. It compares names and
 *  reads no file. */
export function movedDataPath(place: DataPlace, path: string): MovedDataPath | undefined {
  const at = (folder: string | undefined, unless: string | undefined): MovedDataPath | undefined =>
    folder !== undefined && unless !== undefined && within(path, folder) ? { path: placeNow(place, relative(folder, path)), unless } : undefined
  const first = firstDataDir(place)
  return at(formerDataDir(place), path) ?? at(first, first)
}

/** Data in the project's own folder has every name that it had. */
function placeNow({ projectRoot, stateDir }: DataPlace, path: string): string {
  const [name = ""] = path.split(sep)
  return stateDir !== projectStateDir(projectRoot) && isKeptApart(name) ? join(stateDir, KEPT_FILES, path) : join(stateDir, path)
}

/** Stands for what ends a word of a shell command. No command can hold it. */
const END = "\0"
/** What escapes the next character: the shell on Windows is PowerShell, where a backslash separates the names of a path. */
const ESCAPE = sep === "\\" ? "`" : "\\\\"
const SYNTAX = new RegExp(`${ESCAPE}([\\s\\S])|\\$?'([^']*)'|\\$?"([^"${ESCAPE}]*(?:${ESCAPE}[\\s\\S][^"${ESCAPE}]*)*)"|[\\s;|&<>()\`]`, "g")
const ESCAPED_IN_QUOTES = new RegExp(`${ESCAPE}([$\`"\\\\])`, "g")
/** What can stand before a path inside a word, such as an option or a program text in quotes. */
const BEFORE_PATH = "\\s;|&<>()=:,{}@"
const PATH_BOUNDARY = new RegExp(`[${BEFORE_PATH}]`)
const FOLDER_NAME = new RegExp(`${RegExp.escape(FLYWHEEL_DIR_NAME)}(?=$|[${END}${BEFORE_PATH}"'\`\\\\/])`, "g")
const ENDS_IN_SEPARATOR = sep === "\\" ? /[\\/]$/ : /\/$/
/** No path of a supported system is longer, so the text before a folder's name is read no further back. */
const LONGEST_PATH = 4_096

/** The command without its quotes and escapes, and with `END` between its words. */
const literalWords = (command: string): string => command.replace(SYNTAX, (_, escaped?: string, single?: string, double?: string) =>
  escaped ?? single ?? double?.replace(ESCAPED_IN_QUOTES, "$1") ?? END)

/** What the text before a folder's name can be as the start of a path: the whole word, or the part of it after an
 *  assignment, a quote in it, or another character that a path can follow. */
function pathStarts(before: string): readonly string[] {
  const word = before.slice(before.lastIndexOf(END) + 1)
  return [word, word.slice(word.indexOf("=") + 1), word.split(/["'`]/).at(-1) ?? "", word.split(PATH_BOUNDARY).at(-1) ?? ""]
}

/** Whether the text of a shell command names a former data folder. `cwd`
 *  answers where the command runs, and only a relative path asks it. It reads
 *  the text alone, so a path that the shell puts together itself is not seen. */
export function namesFormerDataDir(place: DataPlace, command: string, cwd: () => string): boolean {
  const [former, first] = [formerDataDir(place), firstDataDir(place)]
  if ((former === undefined && first === undefined) || !command.includes(FLYWHEEL_DIR_NAME)) return false
  let directory: string | undefined
  const words = literalWords(command)
  return words.matchAll(FOLDER_NAME).some(({ index }) => pathStarts(words.slice(Math.max(0, index - LONGEST_PATH), index)).some((start) => {
    if (start !== "" && !ENDS_IN_SEPARATOR.test(start)) return false
    const path = start.replace(/^~(?=[\\/])/, homedir) + FLYWHEEL_DIR_NAME
    const folder = isAbsolute(path) ? resolve(path) : resolve(directory ??= cwd(), path)
    return folder === former || (folder === first && !existsSync(folder))
  }))
}
