/** The files that cross between this computer and a cloud machine (ARCH-TOOLS-100).
 *
 *  The machine has the agent's work tree, and a path there means the machine's file. Of the other files here it gets only
 *  a file of a session or of saved agent output that a call names, and the package of a skill when a call names a part of
 *  it, each in the version of that moment. Every other file stays here, because each command of the machine can read what
 *  the machine has. */

import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, normalize, resolve, sep } from "node:path"
import { AGENT_OUTPUTS_DIR, SESSIONS_DIR } from "../../../../infra/platform/files/paths.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { movedPathOf, toolPathOf } from "../../../agent-runtime/tools/files/tool-paths.js"
import { MAX_CALL_DATA_BYTES, type ToolAdmissionContext } from "../../../agent-runtime/tools/types.js"
import { isEnvironmentFile } from "../landing/project-files.js"
import type { MachineCalls } from "./machine-calls.js"
import { below, type MachinePaths } from "./machine-paths.js"

/** The most files that the package of a skill can have to go to a machine. */
const MAX_PACKAGE_FILES = 1_000

const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1024 / 1024)} MB`
const LIMIT = megabytes(MAX_CALL_DATA_BYTES)

/** A file that a call names cannot go to the machine. The text is for the agent. */
export class FileNotSent extends Error {}

export interface MachineFilesInput {
  readonly ask: MachineCalls["ask"]
  readonly paths: Pick<MachinePaths, "toMachine" | "toHome" | "namedIn">
  /** The project's data folder, which has the folders of its sessions and of their saved output. */
  readonly stateDir: ProjectStateDir
  /** The folder that the machine holds: the Git work tree that the agent works in. */
  readonly workTree: string
  /** The folder of each skill package that is a file here. */
  readonly skillPackages: readonly string[]
}

/** Where the file of a path is, for a call. `sent`: a file of Flywheel, which the machine gets first. `computer`: a
 *  file that exists only on this computer. */
type Place = "machine" | "sent" | "computer"

export interface MachineFiles {
  /** File operations relative to the agent's work tree. Neither computer follows links. */
  readonly command: {
    input(path: string, room: number, signal?: AbortSignal): Promise<Uint8Array>
    checkNew(path: string, signal?: AbortSignal): Promise<void>
    create(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>
  }
  /** The path here that a tool input means, and where its file is. */
  locate(path: string, context: Pick<ToolAdmissionContext, "executionCwd" | "projectRoot" | "scratchDir" | "readToolPath">): Promise<{ readonly path: string; readonly place: Place }>
  /** Sends the files at paths of Flywheel's own, and answers what the agent must know about the ones that stay here. A
   *  skill goes as its whole package, without its environment files. The files of any other folder stay.
   *  @throws {FileNotSent} For a file or a package over a limit, or a path that leads out of its folder. Nothing was sent
   *  then. */
  send(paths: readonly string[], signal?: AbortSignal): Promise<readonly string[]>
  /** Sends the files of Flywheel's own that a command names. */
  sendNamed(command: string, executionCwd: string, signal?: AbortSignal): Promise<readonly string[]>
  /** The start of a machine file for a tool of this computer, with the size of the whole file.
   *  @throws {Error} When no regular file is at the path, or when the machine sent more than `maxBytes` or than the size
   *  that it states. */
  read(path: string, maxBytes: number): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly size: number }>
  /** What is at a path of the machine. */
  kind(path: string): Promise<"file" | "directory" | "other" | "absent">
  /** Puts a file that a tool of this computer made for the agent at the same path on the machine. */
  save(path: string, bytes: Uint8Array): Promise<void>
}

/** A file that goes to the machine. `real`: where its bytes are, with every link followed. */
interface HomeFile {
  readonly real: string
  readonly info: Stats
}

const absent = (): undefined => undefined

export function createMachineFiles({ ask, paths, stateDir, workTree, skillPackages }: MachineFilesInput): MachineFiles {
  const sessionFolders = [join(stateDir, SESSIONS_DIR), join(stateDir, AGENT_OUTPUTS_DIR)]
  /** A package in the work tree is the machine's, which the agent can change there. The project's data folder is not
   *  work of the agent, and a machine starts without ignored files, so the packages of that folder go there. */
  const sentPackages = skillPackages.filter((folder) => !below(workTree, folder) || below(stateDir, folder))
  /** The version of each file that went to the machine last, by path. */
  const sent = new Map<string, string>()

  const folderOf = (path: string): string | undefined => [...sessionFolders, ...sentPackages].find((folder) => below(folder, path))

  const versionOf = ({ mtimeMs, size, ino }: Stats): string => `${mtimeMs}:${size}:${ino}`

  /** The files of a skill package by path. Only what is inside the package belongs to it, so a link that leads out is
   *  left out. `keepsEnvironment`: the package has environment files, which are left out too. */
  const packageAt = async (folder: string): Promise<{ readonly files: ReadonlyMap<string, HomeFile>; readonly keepsEnvironment: boolean }> => {
    const files = new Map<string, HomeFile>()
    const root = await realpath(folder)
    let bytes = 0
    let keepsEnvironment = false
    /** `parents`: the real path of each directory above, because a link can lead back to one. */
    const walk = async (directory: string, realDirectory: string, parents: readonly string[]): Promise<void> => {
      const entered = [...parents, realDirectory]
      for (const entry of await readdir(realDirectory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        const inPlace = join(realDirectory, entry.name)
        const real = entry.isFile() ? inPlace : await realpath(inPlace).catch(absent)
        const info = real !== undefined && below(root, real) ? await stat(real).catch(absent) : undefined
        if (real === undefined || !info) continue
        if (info.isDirectory()) {
          if (!entered.includes(real)) await walk(path, real, entered)
        } else if (isEnvironmentFile(path) || isEnvironmentFile(real)) {
          keepsEnvironment = true
        } else if (info.isFile()) {
          files.set(path, { real, info })
          bytes += info.size
          if (files.size > MAX_PACKAGE_FILES || bytes > MAX_CALL_DATA_BYTES) throw new FileNotSent(`The skill package ${folder} holds more than ${MAX_PACKAGE_FILES} files or ${LIMIT}, so none of it goes to a cloud machine.`)
        }
      }
    }
    await walk(folder, root, [])
    return { files, keepsEnvironment }
  }

  const put = async (path: string, bytes: Uint8Array, executable: boolean, signal?: AbortSignal): Promise<void> => {
    await ask({ kind: "put", path: paths.toMachine(path), sha256: createHash("sha256").update(bytes).digest("hex"), executable }, bytes, { signal })
  }

  const send = async (named: readonly string[], signal?: AbortSignal): Promise<readonly string[]> => {
    const notices: string[] = []
    const files = new Map<string, HomeFile>()
    const packages = new Set<string>()
    for (const path of new Set(named)) {
      const folder = folderOf(path)
      const info = folder === undefined ? undefined : await stat(path).catch(absent)
      if (folder === undefined || !info) continue
      const real = await realpath(path)
      if (!below(await realpath(folder), real)) throw new FileNotSent(`${path} leads to a file outside its folder, so it does not go to a cloud machine.`)
      // A script of a skill reads the other files of its package.
      if (sentPackages.includes(folder)) packages.add(folder)
      else if (info.isDirectory()) notices.push(`[The cloud machine has only the files of ${path} that a call named or that were written there. The others stay on the project's computer. Name each file that you need.]`)
      else if (info.size > MAX_CALL_DATA_BYTES) throw new FileNotSent(`${path} is ${megabytes(info.size)}, and a file that goes to a cloud machine can have at most ${LIMIT}.`)
      else if (info.isFile()) files.set(path, { real, info })
    }
    for (const folder of packages) {
      const found = await packageAt(folder)
      for (const [path, file] of found.files) files.set(path, file)
      if (found.keepsEnvironment) notices.push(`[The environment files of the skill package ${folder} (.env and .env.*) stay on the project's computer.]`)
    }
    // Every refusal comes before the first file goes, so the machine never gets a part of what a call needs.
    for (const [path, { real, info }] of files) {
      const version = versionOf(info)
      if (sent.get(path) === version) continue
      const bytes = await readFile(real)
      // Windows has no mode bit for a program, so the first line of a script says it.
      await put(path, bytes, process.platform === "win32" ? bytes.subarray(0, 2).toString() === "#!" : (info.mode & 0o111) !== 0, signal)
      sent.set(path, version)
    }
    return notices
  }

  const root = paths.toMachine(workTree)
  const collision = (path: string) => new FileNotSent(`${path} already exists on the cloud machine.`)
  return {
    command: {
      async input(path, room, signal) {
        const { value: { found, size }, bytes } = await ask({ kind: "read", path, maxBytes: room, command: { root, purpose: "input" } }, undefined, { signal })
        if (found !== "file" || size !== bytes.byteLength || size > room) throw new FileNotSent(`${path} did not arrive whole within the ${LIMIT} limit.`)
        return bytes
      },
      async checkNew(path, signal) {
        const { value: { found } } = await ask({ kind: "read", path, maxBytes: 0, command: { root, purpose: "output" } }, undefined, { signal })
        if (found !== "absent") throw collision(path)
      },
      async create(path, bytes, signal) {
        const { value: { kept } } = await ask({ kind: "put", path, sha256: createHash("sha256").update(bytes).digest("hex"), executable: false, createUnder: root }, bytes, { signal })
        if (kept) throw collision(path)
      },
    },
    async locate(raw, context) {
      const { executionCwd, projectRoot, scratchDir } = context
      const named = paths.toHome(raw)
      const asNamed = resolve(executionCwd, named === "~" || /^~[\\/]/.test(named) ? join(homedir(), named.slice(1)) : named)
      // The tool on the machine maps such a path too and tells the agent. Here it decides which file goes there first.
      const moved = await movedPathOf({ projectRoot, stateDir }, asNamed)
      const here = moved ?? named
      const written = moved ?? asNamed
      const inWorkTree = below(workTree, written) && folderOf(written) === undefined
      // The tools find a file of this computer in another spelling too. In the work tree the names of the machine count.
      const path = inWorkTree ? written : await toolPathOf(context, here)
      if (folderOf(path) !== undefined) return { path, place: "sent" }
      // The tools read a relative path in the session's folder only when it starts with the name of the scratch folder and
      // names nothing in the directory.
      if (scratchDir !== undefined && normalize(here).split(sep)[0] === basename(scratchDir) && !await stat(path).catch(absent)) {
        const ofSession = await toolPathOf(context, here, dirname(scratchDir))
        if (folderOf(ofSession) !== undefined && await stat(ofSession).catch(absent)) return { path: ofSession, place: "sent" }
      }
      if (inWorkTree || below(workTree, path)) return { path, place: "machine" }
      return { path, place: await stat(path).catch(absent) ? "computer" : "machine" }
    },
    send,
    sendNamed: (command, executionCwd, signal) => send([
      ...paths.namedIn(command),
      ...[...command.matchAll(/(?<![\w/\\.-])(?:\.[\\/])?\.flywheel[\\/](?:sessions|agent-outputs)[^\s"'`;|&<>()$*?]*/g)].map(([path]) => resolve(executionCwd, path)),
    ].map((path) => path.replace(/[\\/]+$/, "")), signal),
    async read(path, maxBytes) {
      const { value: { found, size }, bytes } = await ask({ kind: "read", path: paths.toMachine(path), maxBytes })
      if (found !== "file") throw new Error(found === "absent" ? `${path} does not exist on the cloud machine.` : `${path} on the cloud machine is not a file.`)
      if (bytes.byteLength > Math.min(maxBytes, size)) throw new Error(`The cloud machine sent more bytes of ${path} than this computer asked for, or than the size that it stated.`)
      return { bytes, size }
    },
    kind: async (path) => (await ask({ kind: "read", path: paths.toMachine(path), maxBytes: 0 })).value.found,
    async save(path, bytes) {
      if (bytes.byteLength > MAX_CALL_DATA_BYTES) throw new FileNotSent(`${path} is ${megabytes(bytes.byteLength)}, and a file that goes to a cloud machine can have at most ${LIMIT}.`)
      await put(path, bytes, false)
      const info = await stat(path).catch(absent)
      if (info) sent.set(path, versionOf(info))
    },
  }
}
