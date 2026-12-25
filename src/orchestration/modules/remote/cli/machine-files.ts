import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"
import { parseEnv } from "node:util"

import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { accountAuthDir, globalAgentsFile, memoryFiles } from "../../../../infra/platform/files/paths.js"
import { readFileUnder } from "../../../../infra/platform/files/write-file-under.js"
import { isAbsentPath, readSkillPackageBytes, withSkillRoot } from "../../../../workflows/skills/skill-context.js"
import { SKILL_LIMITS } from "../../../../workflows/skills/skill-schema.js"
import { skillStoreRoots } from "../../../../workflows/skills/skills.js"
import { PRUNED_DIR_NAMES } from "../../../agent-runtime/tools/search/search-rules.js"

/** One file or folder that setup can send, and how it gets into the export. */
export interface SetupItem {
  /** Where it goes on the machine, absolute. */
  readonly to: string
  readonly stage: (at: string) => void
}

/** A private file that setup can send: an environment file, or a file that
 *  one names. */
export interface PrivateFile extends SetupItem {
  /** Where it is on this computer, which is the path that the person sees. */
  readonly source: string
  /** Its path inside the project. Absent for a file outside it. */
  readonly path?: string
  readonly bytes: number
}

/** What `environmentFiles` can send of a project. Paths are relative to the
 *  project's root, with `/`. */
export interface ProjectFiles {
  /** The environment files. */
  readonly environments: readonly string[]
  /** Whether a file that one of them names is there to send. A file that Git
   *  tracks is not, because it travels with the repository. */
  readonly isPrivate: (path: string) => Promise<boolean>
}

/** Joins `parts` into a path on the machine. The machine is always POSIX, and
 *  this computer can be Windows, so a part can have this computer's separator. */
export function machinePath(...parts: readonly string[]): string {
  return posix.join(...parts.map((part) => part.split(sep).join("/")))
}

/** Never replaces a file, so a wrong place loses nothing. */
function writePrivate(at: string, data: Uint8Array): void {
  writeFileSync(at, data, { mode: 0o600, flag: "wx" })
}

const isWithin = (path: string, folder: string): boolean => path === folder || path.startsWith(folder + sep)

/** `path` with every link on the way resolved, or itself when nothing is there. */
function realPath(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined ? path : realpathSync(path)
}

/** What no `.env` file can make setup send: Flywheel's sign-ins and the AWS
 *  credentials, by either of their paths. */
function neverSent({ accountHome, userDataRoot }: StartupDirectories): (path: string) => boolean {
  const kept = [accountAuthDir(userDataRoot), join(accountHome, ".aws", "credentials")].flatMap((path) => [path, realPath(path)])
  return (path) => kept.some((folder) => isWithin(path, folder))
}

/** The account's own files outside Flywheel's skills and memory: the
 *  instructions and personas that every project reads, and the AWS profiles.
 *  `~/.aws/config` holds no secret. `~/.aws/credentials` does, so it stays. */
export function accountFiles({ accountHome, userDataRoot }: StartupDirectories, home: string): SetupItem[] {
  const personas = join(userDataRoot, "agents")
  const files = [globalAgentsFile(accountHome), join(accountHome, ".aws", "config"),
    ...(lstatSync(personas, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(personas).filter((name) => name.endsWith(".md")).map((name) => join(personas, name)) : [])]
  return files.flatMap((file) => {
    const path = relative(accountHome, file).split(sep).join("/")
    const bytes = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileUnder(accountHome, path, { maxBytes: Number.MAX_SAFE_INTEGER }) : undefined
    return bytes === undefined ? [] : [{ to: machinePath(home, path), stage: (at: string) => { writePrivate(at, bytes) } }]
  })
}

/** The environment files of the project at `root` and the files that they
 *  name. A value is read as data, never as shell code. A named file counts by
 *  its real place, so a linked folder of the project never makes an outside
 *  file look like one of the project. In the copies, paths into `root` and
 *  into this home point to `machine`. A named file stays unopened until its
 *  item is staged, after the person saw its path. */
export async function environmentFiles(directories: StartupDirectories, root: string, machine: { readonly home: string; readonly root: string }, project: ProjectFiles): Promise<readonly PrivateFile[]> {
  const never = neverSent(directories)
  const projectFolders = [root, realPath(root)]
  const homeFolders = [directories.accountHome, realPath(directories.accountHome)]
  const pathIn = (folders: readonly string[], path: string): string | undefined => {
    const folder = folders.find((candidate) => isWithin(path, candidate))
    return folder === undefined ? undefined : relative(folder, path)
  }
  const placeOnMachine = (path: string): string | undefined => {
    const [inProject, inHome] = [pathIn(projectFolders, path), pathIn(homeFolders, path)]
    return inProject !== undefined ? machinePath(machine.root, inProject) : inHome !== undefined ? machinePath(machine.home, inHome) : undefined
  }
  const environments = new Set(project.environments)
  const named = new Map<string, PrivateFile>()
  const files: PrivateFile[] = []
  for (const path of environments) {
    const read = readFileUnder(root, path, { maxBytes: Number.MAX_SAFE_INTEGER })
    if (read === undefined) continue
    const text = read.toString("utf8")
    const replacements = new Map<string, string>()
    for (const value of Object.values(parseEnv(text))) {
      if (!value || !(value.startsWith("~/") || isAbsolute(value)) || value.includes("\n")) continue
      const source = value.startsWith("~/") ? resolve(directories.accountHome, value.slice(2)) : resolve(value)
      const real = regularFile(source)
      // A path can name a folder or a tool that only the machine will create.
      const to = real === undefined ? placeOnMachine(source)
        : placeOnMachine(real) ?? (pathIn(projectFolders, source) === undefined ? placeOnMachine(source) ?? source : real)
      if (to === undefined) continue
      replacements.set(value, to)
      if (real === undefined || never(source) || never(real) || named.has(real)) continue
      const inProject = pathIn(projectFolders, real)?.split(sep).join("/")
      if (inProject !== undefined && (environments.has(inProject) || !await project.isPrivate(inProject))) continue
      named.set(real, {
        to, source: inProject === undefined ? real : join(root, inProject), bytes: lstatSync(real).size,
        ...(inProject === undefined ? {} : { path: inProject }),
        stage(at) {
          if (regularFile(real) !== real) throw new Error(`Could not read ${real}.`)
          copyFileSync(real, at, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
          chmodSync(at, 0o600)
        },
      })
    }
    const rewritten = Buffer.from(text.replace(/^([ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*)(["']?)([^\r\n]*?)\2([ \t]*(?:#.*)?)$/gm,
      (line: string, key: string, quote: string, value: string, suffix: string) => {
        const target = replacements.get(value)
        return target === undefined ? line : `${key}${quote}${target}${quote}${suffix}`
      }))
    files.push({ to: machinePath(machine.root, path), source: join(root, path), path, bytes: rewritten.length, stage: (at) => { writePrivate(at, rewritten) } })
  }
  return [...files, ...named.values()]
}

/** The real path of the file at `path`, or nothing when `path` is itself a
 *  link or is no file. */
function regularFile(path: string): string | undefined {
  try {
    return lstatSync(path).isFile() ? realpathSync(path) : undefined
  } catch {
    // A file-system error can quote a private value verbatim.
    return undefined
  }
}

/** The files of the one repository at `root`, as Git lists them, with no walk
 *  of the checkout: for a machine that has its own clone of it. */
export async function repositoryPrivateFiles(root: string, run: OwnedCommandRunner): Promise<ProjectFiles> {
  const listed = await run(["git", "-C", root, "ls-files", "--others", "-z", "--",
    ":(glob)**/.env", ":(glob)**/.env.*", ...PRUNED_DIR_NAMES.map((dir) => `:(exclude,glob)**/${dir}/**`)])
  if (listed.exitCode !== 0 || listed.stdoutTruncated) throw new Error("Git could not list the untracked .env files of this project.")
  return {
    environments: listed.stdout.split("\0").filter((path) => path !== "" && lstatSync(join(root, path)).isFile()),
    isPrivate: async (path) => !dirname(path).split("/").some((dir) => PRUNED_DIR_NAMES.includes(dir))
      && (await run(["git", "-C", root, "ls-files", "--error-unmatch", "--", join(root, path)])).exitCode !== 0,
  }
}

/** Reads the same skill packages Flywheel admits, including archived packages,
 *  plus the current memory files. No store or history travels with them. */
export function flywheelFiles(directories: StartupDirectories, home: string, project: string | undefined, error: (line: string) => void): SetupItem[] {
  const items: SetupItem[] = []
  for (const store of skillStoreRoots(directories)) {
    const local = store.reach === "project" ? directories.projectRoot : directories.accountHome
    const destination = store.reach === "project" ? project : home
    if (destination === undefined) continue
    for (const dir of [store.dir, join(store.dir, ".archive")]) {
      try {
        withSkillRoot(dir, (root) => {
          for (const name of root.listPackageDirs(SKILL_LIMITS.packages)) {
            try {
              const binding = root.bindPackage(name)
              if (binding === undefined) continue
              const skill = readSkillPackageBytes(binding, "external")
              if (!skill) continue
              items.push({
                to: machinePath(destination, relative(local, dir), name),
                stage(at) {
                  for (const [path, { content, executable }] of skill) {
                    mkdirSync(join(at, dirname(path)), { recursive: true, mode: 0o700 })
                    writeFileSync(join(at, path), content, { mode: executable ? 0o700 : 0o600 })
                  }
                },
              })
            } catch {
              error(`${join(dir, name)}: could not read the skill.`)
            }
          }
        })
      } catch (cause) {
        if (!isAbsentPath(cause)) error(`${dir}: could not read skills.`)
      }
    }
  }
  for (const [local, destination, path] of [[directories.accountHome, home, memoryFiles.global], [directories.projectRoot, project, memoryFiles.project]] as const) {
    if (destination === undefined) continue
    try {
      const bytes = readFileUnder(local, path, { maxBytes: Number.MAX_SAFE_INTEGER })
      if (bytes !== undefined) items.push({ to: machinePath(destination, path), stage: (at) => { writePrivate(at, bytes) } })
    } catch {
      error(`${join(local, path)}: could not read memory.`)
    }
  }
  return items
}
