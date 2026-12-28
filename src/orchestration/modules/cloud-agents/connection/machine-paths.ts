/** The paths of a cloud machine, as the project's computer names them (ARCH-DIRECTORIES-029).
 *
 *  Both computers name a file by one absolute path. A Windows path has one Linux form, `C:\work` as `/mnt/c/work` and
 *  `\\server\share` as `/mnt/unc/server/share`, and this owner alone maps the two. Inputs can hold either form. */

import homePath, { posix, win32 } from "node:path"
import { physicalPathWithMissingTail } from "../../../../infra/platform/files/canonical-path.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { ContainedPathError } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { isRuntimeScratchEntry, SESSIONS_DIR } from "../../../../infra/platform/files/paths.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { unescapeShellPath } from "../../../agent-runtime/tools/files/tool-paths.js"
import type { RuntimePlatform } from "../../../agent-runtime/tools/bash/bash-script.js"

export interface MachinePaths {
  /** The path on the machine of a path that a tool input holds. A relative path keeps its place, with the separators of
   *  the machine. */
  toMachine(path: string): string
  /** The path on the project's computer of a path of the machine. A path without a form there stays as it is. */
  toHome(path: string): string
  /** The paths below a known folder that a command names, as this computer names them. A shell pattern or a variable ends
   *  a path. */
  namedIn(command: string): readonly string[]
  /** Writes each absolute path below a known folder as the machine names it, in a command that holds other text too. */
  commandToMachine(command: string): string
  /** Writes the paths in the header lines of a patch as the machine names them. File content stays. */
  patchToMachine(patch: string): string
  /** Writes each path below a known folder as the project's computer names it, in a text of the machine. */
  textToHome(text: string): string
}

const same = (text: string): string => text

const DRIVE = /^(?:\\\\\?\\)?([A-Za-z]):(?:[\\/]+(.*))?$/s
const SHARE = /^[\\/]{2}(?:\?[\\/]UNC[\\/])?([^\\/?.][^\\/]*)[\\/]+([^\\/]+)(?:[\\/]+(.*))?$/s
const MACHINE_SHARE = /^\/mnt\/unc\/([^/]+)\/([^/]+)(?:\/(.*))?$/s
const MACHINE_DRIVE = /^\/mnt\/([a-z])(?:\/(.*))?$/s
const PATCH_PATH = /^(\*\*\* (?:Add File|Delete File|Update File|Move to): )(.+)$/gm

const forward = (path: string): string => path.replace(/[\\/]+/g, "/")
const backward = (path: string): string => path.replaceAll("/", "\\")
const joined = (start: string, separator: string, rest: string | undefined): string => rest === undefined || rest === "" ? start : `${start}${separator}${rest}`

function windowsToMachine(path: string): string {
  const [, drive, onDrive] = DRIVE.exec(path) ?? []
  if (drive !== undefined) return joined(`/mnt/${drive.toLowerCase()}`, "/", onDrive && forward(onDrive))
  const [, server, share, rest] = SHARE.exec(path) ?? []
  if (server !== undefined && share !== undefined && !path.startsWith("/")) return joined(`/mnt/unc/${server}/${share}`, "/", rest && forward(rest))
  return path.startsWith("/") ? path : forward(path)
}

function machineToWindows(path: string): string {
  const [, server, share, rest] = MACHINE_SHARE.exec(path) ?? []
  if (server !== undefined && share !== undefined) return joined(`\\\\${server}\\${share}`, "\\", rest && backward(rest))
  const [, drive, onDrive] = MACHINE_DRIVE.exec(path) ?? []
  return drive === undefined ? path : `${drive.toUpperCase()}:\\${onDrive === undefined ? "" : backward(onDrive)}`
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The characters that end a path in a text. A path inside quotes ends at its closing quote, so it can hold spaces. */
const PATH_END = /[\s"'`;|&<>()$*?:,]/

/** Each path of `text` that starts as `start` finds, a pattern that ends with the name of a folder.
 *  @yields {{ from: number, to: number }} The place of a path, in order. */
function* pathsIn(text: string, start: RegExp): Generator<{ readonly from: number; readonly to: number }> {
  let done = 0
  for (const match of text.matchAll(start)) {
    if (match.index < done) continue
    const opening = text[match.index - 1]
    const named = match.index + match[0].length
    const closing = opening === '"' || opening === "'" || opening === "`" ? text.indexOf(opening, named) : -1
    done = named
    if (closing !== -1 && !text.slice(named, closing).includes("\n")) done = closing
    else while (done < text.length && !(PATH_END.test(text.charAt(done)) && text[done - 1] !== "\\")) done += 1
    yield { from: match.index, to: done }
  }
}

function replacePaths(text: string, start: RegExp, map: (path: string) => string): string {
  let result = ""
  let done = 0
  for (const { from, to } of pathsIn(text, start)) {
    result += text.slice(done, from) + map(text.slice(from, to))
    done = to
  }
  return result + text.slice(done)
}

/** The end of a folder's name. */
const boundary = "(?![\\w.-])"
/** A part of a folder's name as a shell command can write it, with or without an escape before each space. */
const inShell = (part: string): string => escaped(part).replaceAll(" ", "\\\\? ")

/** The paths of a machine whose agent knows `folders`, absolute folders of the project's computer. */
export function createMachinePaths(folders: readonly string[], platform: RuntimePlatform = process.platform): MachinePaths {
  if (platform !== "win32") {
    const inCommand = new RegExp(`(?<![\\w/.-])(?:${folders.map(inShell).join("|")})${boundary}`, "g")
    return {
      toMachine: same, toHome: same, commandToMachine: same, patchToMachine: same, textToHome: same,
      namedIn: (command) => folders.length === 0 ? [] : [...pathsIn(command, inCommand)].map(({ from, to }) => unescapeShellPath(command.slice(from, to))),
    }
  }
  // The longest folder first, because one can hold another.
  const known = folders.toSorted((a, b) => b.length - a.length).map((folder) => ({ folder, name: folder.toLowerCase(), machine: windowsToMachine(folder) }))
  const inCommand = new RegExp(`(?<![\\w/\\\\])(?:${known.map(({ folder }) => folder.split(/[\\/]+/).map(inShell).join("[\\\\/]+")).join("|")})${boundary}`, "gi")
  const inText = new RegExp(`(?<![\\w/.-])(?:${known.map(({ machine }) => escaped(machine)).join("|")})${boundary}`, "g")
  /** Windows finds a folder in any case and Linux in one, so a path below a known folder starts with its own spelling. */
  const toMachine = (path: string): string => {
    const machine = windowsToMachine(path)
    const root = known.find(({ machine: start }) => machine.toLowerCase() === start.toLowerCase() || machine.toLowerCase().startsWith(`${start.toLowerCase()}/`))
    return root ? root.machine + machine.slice(root.machine.length) : machine
  }
  const shellPathToMachine = (path: string): string => path.includes("\\ ") ? toMachine(path.replaceAll("\\ ", " ")).replaceAll(" ", "\\ ") : toMachine(path)
  return {
    toMachine,
    toHome: machineToWindows,
    namedIn: (command) => known.length === 0 ? [] : [...pathsIn(command, inCommand), ...pathsIn(command, inText)].map(({ from, to }) => machineToWindows(toMachine(command.slice(from, to).replaceAll("\\ ", " ")))),
    commandToMachine: (command) => known.length === 0 ? command : replacePaths(command, inCommand, shellPathToMachine),
    patchToMachine: (patch) => patch.replace(PATCH_PATH, (_line, header: string, path: string) => header + toMachine(path)),
    textToHome: (text) => known.length === 0 ? text : replacePaths(text, inText, machineToWindows),
  }
}

/** Whether `path` is `folder` or below it. */
export function below(folder: string, path: string, platform: RuntimePlatform = process.platform): boolean {
  const { relative, isAbsolute, sep } = platform === "win32" ? win32 : posix
  const between = relative(folder, path)
  return !isAbsolute(between) && between !== ".." && !between.startsWith(`..${sep}`)
}

/** The target of a scratch file below the folder that holds the project's data folder. Unlike a change record, this
 *  permits a write without a landing. Check the existing part from there without following even a link to another scratch
 *  folder.
 *  @throws {Error} For a foreign path, a runtime entry, or a path that cannot be checked. Creates nothing. */
export function scratchTarget(stateDir: ProjectStateDir, path: string) {
  const sessions = homePath.join(stateDir, SESSIONS_DIR)
  const foreign = () => new Error(`The cloud machine sent a file as scratch that is in no scratch folder: ${path}`)
  if (!homePath.isAbsolute(path) || homePath.resolve(path) !== path || !below(sessions, path) || path.includes("\0")) throw foreign()

  const parts = homePath.relative(sessions, path).split(homePath.sep)
  const [, folder, entry] = parts
  const name = parts.pop()
  if (folder !== "scratch" || !entry || !name || isRuntimeScratchEntry(entry.toLowerCase())) throw foreign()
  if (path.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")) throw foreign()

  const base = homePath.dirname(stateDir)
  const dirs = [homePath.basename(stateDir), SESSIONS_DIR, ...parts]
  let parent
  try {
    parent = openExistingContainedDirectory(base, dirs, { noFollowBase: true })
    parent?.hasRegularFile(name)
  } catch (error) {
    if (error instanceof ContainedPathError) throw foreign()
    throw error
  } finally {
    parent?.close()
  }
  return { base, dirs, name }
}

/** Whether this computer takes a change of the file at `path` from a cloud machine (ARCH-BOUNDARIES-018): an absolute path
 *  in the work tree or in the scratch folder of a session, by its spelling and also where the links of this computer lead.
 *  Git's own files and Flywheel's state never come back from a machine. */
export function takesChange(path: string, { workTree, sessions }: { readonly workTree: string; readonly sessions: string }, platform: RuntimePlatform = process.platform): boolean {
  const { relative, isAbsolute, sep } = platform === "win32" ? win32 : posix
  const inside = (file: string, tree: string, sessionFolders: string): boolean => {
    if (below(sessionFolders, file, platform)) {
      const [, folder, name] = relative(sessionFolders, file).split(sep)
      return folder === "scratch" && name !== undefined
    }
    return below(tree, file, platform) && !relative(tree, file).split(sep).some((part) => [".git", ".flywheel"].includes(part.toLowerCase()))
  }
  if (!isAbsolute(path) || !inside(path, workTree, sessions)) return false
  try {
    return inside(physicalPathWithMissingTail(path), physicalPathWithMissingTail(workTree), physicalPathWithMissingTail(sessions))
  } catch {
    // Nobody can say where the path leads, such as in a loop of links.
    return false
  }
}
