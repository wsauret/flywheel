import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"
import { parseEnv } from "node:util"

import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import type { AccountDirectories, ProjectDirectories, StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { accountAuthDir, globalAgentsFile, memoryFiles, PROJECT_SETTINGS_FILE } from "../../../../infra/platform/files/paths.js"
import { isProjectStateDir, stateDirLocation } from "../../../../infra/platform/files/project-state-directory.js"
import { readFileUnder, type ContainedFileLocation } from "../../../../infra/platform/files/write-file-under.js"
import { projectsDir } from "../../../../infra/projects/project-records.js"
import { isAbsentPath, readSkillPackageBytes, withSkillRoot } from "../../../../workflows/skills/skill-context.js"
import { SKILL_LIMITS } from "../../../../workflows/skills/skill-schema.js"
import { skillStoreRoots } from "../../../../workflows/skills/skills.js"
import { PRUNED_DIR_NAMES } from "../../../agent-runtime/tools/search/search-rules.js"
import { isKeptSettings, movedDataPath } from "../../../workspace-state/former-data-folder.js"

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

/** What `environmentFiles` can send of a project. */
export interface ProjectFiles {
  /** A fresh checkout sends only private files, not the local tree. */
  readonly privateOnly?: true
  /** The folders that hold the project's files. */
  readonly folders: readonly SentFolder[]
  /** The environment files, by their paths on this computer. */
  readonly environments: readonly string[]
  /** Whether a file that one of them names is there to send, by its path on
   *  this computer. A file that Git tracks is not, because it travels with
   *  the repository. */
  readonly isPrivate: (source: string) => Promise<boolean>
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

/** A folder on this computer whose files setup sends. */
export interface SentFolder {
  readonly source: string
  /** Its place among the sent files, relative to their root, with `/`. */
  readonly path: string
}

/** Where a file or folder of this computer is among the files that setup
 *  sends: in the first of `folders` that holds it, also by its real path. */
export function placeAmong(folders: readonly SentFolder[], file: string): { readonly folder: SentFolder; readonly inside: string; readonly path: string } | undefined {
  for (const spelled of [(folder: string): string => folder, realPath]) {
    const folder = folders.find(({ source }) => isWithin(file, spelled(source)))
    if (folder === undefined) continue
    const inside = relative(spelled(folder.source), file).split(sep).join("/")
    return { folder, inside, path: [folder.path, inside].filter((part) => part !== "").join("/") }
  }
  return undefined
}

/** `path` with every link on the way resolved, or itself when nothing is there. */
function realPath(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined ? path : realpathSync(path)
}

/** What no `.env` file can make setup send: Flywheel's sign-ins, the AWS
 *  credentials, and the settings of a project, which can hold keys, by either
 *  of their paths, also those that a move kept apart. */
function neverSent(directories: StartupDirectories, root: string, environments: readonly NodeJS.Dict<string>[], project: ProjectFiles): (path: string) => boolean {
  const { accountHome, userDataRoot, executionCwd } = directories
  // A clone places the selected project's data under the checkout, even
  // when setup started in a different project.
  const data = project.folders.find(folder => folder.path !== "")
  const place = data && isProjectStateDir(data.source)
    ? { projectRoot: dirname(join(root, data.path)), stateDir: data.source, userDataRoot }
    : directories
  const kept = [accountAuthDir(userDataRoot), join(accountHome, ".aws")].flatMap((path) => [path, realPath(path)])
  const credentials = new Set<string>()
  const entries = [projectsDir(userDataRoot), realPath(projectsDir(userDataRoot))]
  const isSettings = (path: string): boolean => entries.some((folder) => {
    if (!isWithin(path, folder)) return false
    const inEntry = relative(folder, path).split(sep).slice(1).join("/")
    return inEntry === PROJECT_SETTINGS_FILE || isKeptSettings(inEntry)
  })
  for (const env of [process.env, ...environments]) {
    for (const value of [env.AWS_SHARED_CREDENTIALS_FILE, env.AWS_CONFIG_FILE, env.AWS_WEB_IDENTITY_TOKEN_FILE, env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE]) {
      if (!value) continue
      const source = value.startsWith("~/") ? resolve(accountHome, value.slice(2)) : resolve(env === process.env ? executionCwd : root, value)
      credentials.add(source)
      let real: string
      try {
        const moved = movedDataPath(place, source)
        const current = moved && statSync(moved.unless, { throwIfNoEntry: false }) === undefined ? moved.path : source
        credentials.add(current)
        real = realpathSync(current)
      } catch (cause) {
        if (isAbsentPath(cause)) continue
        throw new Error("Setup could not check the location of an AWS credential file.", { cause })
      }
      credentials.add(real)
      // A clone sends the rest of the project tree, even without --copy-env.
      if (!project.privateOnly && placeAmong(project.folders, real) && regularFile(real)) throw new Error("Move the AWS credential file outside the project before setup.")
    }
  }
  return (path) => credentials.has(path) || isSettings(path) || kept.some((folder) => isWithin(path, folder))
}

const SSO_SETTING = /^sso_(session|region|account_id|role_name|start_url|registration_scopes)$/
const PROFILE_SETTING = /^(region|output|source_profile|role_arn|role_session_name|duration_seconds|mfa_serial|retry_mode|max_attempts|sts_regional_endpoints)$/

/** In AWS INI files a more deeply indented line belongs to the previous
 *  option, even when it looks like another setting or section. */
function portableAwsConfig(bytes: Buffer, profile?: string): Buffer {
  const sections = new Map<string, Map<string, string>>()
  let settings: Map<string, string> | undefined
  let indent = Infinity
  for (const raw of bytes.toString("utf8").split(/\r\n?|\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#") || line.startsWith(";")) continue
    const depth = raw.search(/\S/)
    if (depth > indent) continue
    if (line.startsWith("[")) {
      indent = Infinity
      const name = /^\[(default|(?:profile|sso-session)\s+[^\]]+)\]$/.exec(line)?.[1]
      settings = undefined
      if (name) {
        settings = new Map()
        sections.set(name, settings)
      }
      continue
    }
    indent = depth
    const match = /^(\w+)\s*[:=]\s*(.+)$/.exec(line)
    const key = match?.[1]?.toLowerCase()
    const value = match?.[2]?.trim()
    if (key && value && (SSO_SETTING.test(key) || (profile === undefined && PROFILE_SETTING.test(key)))) settings?.set(key, value)
  }
  const lines: string[] = []
  const append = (name: string) => {
    const entries = sections.get(name)
    if (!entries || (profile !== undefined && !entries.size)) return
    lines.push(`[${name}]`)
    for (const [key, value] of entries) lines.push(`${key} = ${value}`)
  }
  if (profile === undefined) {
    for (const name of sections.keys()) append(name)
  } else {
    const name = profile === "default" ? profile : `profile ${profile}`
    append(name)
    const session = sections.get(name)?.get("sso_session")
    if (session) append(`sso-session ${session}`)
  }
  return Buffer.from(lines.length ? `${lines.join("\n")}\n` : "")
}

/** With an explicit AWS profile but no Flywheel profile, a fresh machine
 *  takes only the named profile's SSO settings and the session they use. */
export function awsSignInFile({ accountHome }: AccountDirectories, home: string, profile: string): SetupItem | undefined {
  const bytes = readFileUnder(accountHome, ".aws/config", { maxBytes: Number.MAX_SAFE_INTEGER })
  if (!bytes) return
  const portable = portableAwsConfig(bytes, profile)
  if (!portable.length) return
  return { to: machinePath(home, ".aws/config"), stage: (at) => writePrivate(at, portable) }
}

/** The account's own files outside Flywheel's skills and memory: the
 *  instructions and personas that every project reads, and the AWS profiles.
 *  Keep credentials out even when someone put them in the config file. */
export function accountFiles({ accountHome, userDataRoot }: AccountDirectories, home: string): SetupItem[] {
  const personas = join(userDataRoot, "agents")
  const files = [globalAgentsFile(accountHome), join(accountHome, ".aws", "config"),
    ...(lstatSync(personas, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(personas).filter((name) => name.endsWith(".md")).map((name) => join(personas, name)) : [])]
  return files.flatMap((file) => {
    const path = relative(accountHome, file).split(sep).join("/")
    const bytes = lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileUnder(accountHome, path, { maxBytes: Number.MAX_SAFE_INTEGER }) : undefined
    if (!bytes) return []
    const portable = path !== ".aws/config" ? bytes : portableAwsConfig(bytes)
    return [{ to: machinePath(home, path), stage: (at: string) => { writePrivate(at, portable) } }]
  })
}

// Strip whole assignments before path discovery, including repeated keys and
// quoted multiline values. Even an empty copy must claim its path in a clone.
// Bun accepts ASCII whitespace before the separator. A colon consumes one
// whitespace character (even a newline), then only horizontal space is skipped.
const INLINE_AWS_CREDENTIAL = /^[\uFEFF \t\v\f]*(?:export[ \t-\r]+)?AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|SECURITY_TOKEN|CONTAINER_AUTHORIZATION_TOKEN|BEARER_TOKEN_BEDROCK)[ \t-\r]*(?:=|:[ \t-\r])[ \t\v\f]*(?:(["'`])(?:\\[\s\S]|[^\\])*?\1)?[^\r\n]*(?:\r\n?|\n|$)/gm

/** The environment files of a project and the files that they name. A value
 *  is read as data, never as shell code. A named file counts by its real
 *  place, so a linked folder of the project never makes an outside file look
 *  like one of the project. In the copies, paths into the project's folders and
 *  into this home point to `machine`. A named file stays unopened until its
 *  item is staged, after the person saw its path. */
export async function environmentFiles(directories: StartupDirectories, root: string, machine: { readonly home: string; readonly root: string }, project: ProjectFiles): Promise<readonly PrivateFile[]> {
  const home: readonly SentFolder[] = [{ source: directories.accountHome, path: "" }]
  const placeOnMachine = (path: string): string | undefined => {
    const [inProject, inHome] = [placeAmong(project.folders, path), placeAmong(home, path)]
    return inProject !== undefined ? machinePath(machine.root, inProject.path) : inHome !== undefined ? machinePath(machine.home, inHome.path) : undefined
  }
  const environments = new Set(project.environments)
  const named = new Map<string, PrivateFile>()
  const files: PrivateFile[] = []
  const inputs = [...environments].flatMap(environment => {
    const own = placeAmong(project.folders, environment)
    if (!own) return []
    const text = readFileUnder(own.folder.source, own.inside, { maxBytes: Number.MAX_SAFE_INTEGER })?.toString("utf8").replace(INLINE_AWS_CREDENTIAL, "")
    return text === undefined ? [] : [{ environment, own, text, env: parseEnv(text) }]
  })
  const never = neverSent(directories, root, inputs.map(input => input.env), project)
  for (const { environment, own, text, env } of inputs) {
    if (never(environment) || never(realPath(environment))) continue
    const replacements = new Map<string, string>()
    for (const value of Object.values(env)) {
      if (!value || !(value.startsWith("~/") || isAbsolute(value)) || value.includes("\n")) continue
      const source = value.startsWith("~/") ? resolve(directories.accountHome, value.slice(2)) : resolve(value)
      const real = regularFile(source)
      // A path can name a folder or a tool that only the machine will create.
      const to = real === undefined ? placeOnMachine(source)
        : placeOnMachine(real) ?? (placeAmong(project.folders, source) === undefined ? placeOnMachine(source) ?? source : real)
      if (to === undefined) continue
      replacements.set(value, to)
      if (real === undefined || never(source) || never(real) || named.has(real)) continue
      const inProject = placeAmong(project.folders, real)
      const shown = inProject === undefined ? real : join(inProject.folder.source, inProject.inside)
      if (inProject !== undefined && (environments.has(shown) || !await project.isPrivate(shown))) continue
      named.set(real, {
        to, source: shown, bytes: lstatSync(real).size,
        ...(inProject === undefined ? {} : { path: inProject.path }),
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
    files.push({ to: machinePath(machine.root, own.path), source: environment, path: own.path, bytes: rewritten.length, stage: (at) => { writePrivate(at, rewritten) } })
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
    privateOnly: true,
    folders: [{ source: root, path: "" }],
    environments: listed.stdout.split("\0").flatMap((path) => path !== "" && lstatSync(join(root, path)).isFile() ? [join(root, path)] : []),
    isPrivate: async (source) => !dirname(relative(root, source)).split(sep).some((dir) => PRUNED_DIR_NAMES.includes(dir))
      && (await run(["git", "-C", root, "ls-files", "--error-unmatch", "--", source])).exitCode !== 0,
  }
}

/** Reads the same skill packages Flywheel admits, including archived packages,
 *  plus the current memory files. No store or history travels with them.
 *  Those of the project go to `remoteState`, the data folder of the project on
 *  the machine, and stay here without one. */
export function flywheelFiles(directories: ProjectDirectories, home: string, remoteState: string | undefined, error: (line: string) => void): SetupItem[] {
  const items: SetupItem[] = []
  for (const store of skillStoreRoots(directories)) {
    const local = store.reach === "project" ? directories.stateDir : directories.accountHome
    const destination = store.reach === "project" ? remoteState : home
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
  const globalMemory: ContainedFileLocation = { baseDir: directories.accountHome, relativePath: memoryFiles.global }
  for (const [local, destination, path] of [[globalMemory, home, memoryFiles.global], [stateDirLocation(directories.stateDir, memoryFiles.project), remoteState, memoryFiles.project]] as const) {
    if (destination === undefined) continue
    try {
      const bytes = readFileUnder(local.baseDir, local.relativePath, { maxBytes: Number.MAX_SAFE_INTEGER })
      if (bytes !== undefined) items.push({ to: machinePath(destination, path), stage: (at) => { writePrivate(at, bytes) } })
    } catch {
      error(`${join(local.baseDir, local.relativePath)}: could not read memory.`)
    }
  }
  return items
}
