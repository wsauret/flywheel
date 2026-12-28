import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path"

import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"
import type { ProjectFolders } from "../../../../../infra/platform/files/directory-authorities.js"
import { FLYWHEEL_DIR_NAME, projectStateDir, type ProjectStateDir } from "../../../../../infra/platform/files/project-state-directory.js"
import { CLOUD_WORK_DIR, LOG_DIR, ownerPidRelativePath, PROMPT_HISTORY_FILE, resolveComposerHistoryPath, resolveEventStoreDbFile, SAVED_WORK_DIR, SESSIONS_DIR } from "../../../../../infra/platform/files/paths.js"
import { errnoCode } from "../../../../../infra/platform/files/system-error.js"
import { isRecord } from "../../../../../infra/guards/record.js"
import { readEventStoreFile } from "../../../../../infra/substrate/store/event-store-snapshot.js"
import { holdsStore, MOVE_NOTE } from "../../../../../infra/projects/project-place.js"
import { OPEN_MARKER } from "../../../../app-service/runtime/project-serving-lane.js"
import { ENTRY_FILES, isKeptSettings } from "../../../../workspace-state/former-data-folder.js"
import { isLock, withStoreHeld } from "../../../../workspace-state/project-state-lease.js"
import { DATABASE_MEMBERS } from "../../../../workspace-state/store-files.js"
import { WORKFLOW_RUN_FACT_TYPES } from "../../../../../workflows/run/run-facts.js"
import { PRUNED_DIR_NAMES } from "../../../../agent-runtime/tools/search/search-rules.js"
import type { ProjectFiles, SentFolder } from "../machine-files.js"

/** What a clone reads of this computer. It never writes or migrates a
 *  project's own state, which another release on this computer can serve at the
 *  same moment. While it reads the store it owns it as a reader, which keeps
 *  out only a Flywheel on another system. */

/** Whether the clone has a store to send. A move that was cut leaves the store
 *  without its name, and `withStoreHeld` then says what to do. A stub and an
 *  empty store hold no sessions. */
export const hasStoreToSend = (stateDir: ProjectStateDir): boolean => existsSync(join(stateDir, MOVE_NOTE)) || holdsStore(stateDir)

/** The ids of the auth profiles that the project's chats and workflow runs
 *  use, as far as they name one. */
export function chatProfiles(stateDir: ProjectStateDir): ReadonlySet<string> {
  const profiles = new Set<string>()
  const store = resolveEventStoreDbFile(stateDir)
  if (!hasStoreToSend(stateDir)) return profiles
  withStoreHeld(stateDir, () => readEventStoreFile(store, (reader) => {
    for (const { payload } of reader.read({ types: ["session.created", "session.auth.profile.selected", ...WORKFLOW_RUN_FACT_TYPES] })) {
      const id = isRecord(payload.settings) ? payload.settings.authProfileId : payload.authProfileId
      if (typeof id === "string") profiles.add(id.toLowerCase())
    }
  }))
  return profiles
}

/** The folder that a clone of `projectRoot` copies: its whole repository, or
 *  the project itself when no repository holds it. */
export function cloneRoot(projectRoot: string): string {
  for (let current = projectRoot; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return current
    if (dirname(current) === current) return projectRoot
  }
}

/** A name in `PRUNED_DIR_NAMES` that a folder without Git can also use for
 *  its own sources, so only Git can say that it is rebuilt. */
const OFTEN_SOURCE = new Set(["build", "dist", "out", "target", "vendor", "coverage"])

export interface TreeEntry {
  /** Relative to the copied root, with `/`. */
  readonly path: string
  readonly source: string
  readonly kind: "directory" | "file" | "link"
  readonly size: number
}

/** What a clone copies. Paths are relative to the copied root. */
export interface CloneEntries {
  /** The files of the copied root. Of the project's `.flywheel` folder, only
   *  what Git tracks there is among them. */
  readonly tree: readonly TreeEntry[]
  /** What Flywheel keeps of the project, wherever that is here, at the paths
   *  that it has in the project's `.flywheel` folder on a machine. Empty when
   *  Flywheel keeps nothing of the project. */
  readonly data: readonly TreeEntry[]
  /** The project's `.flywheel` folder cannot hold both: Git tracks something
   *  there that the data has not, or has in another form, such as a store. */
  readonly dataApart: boolean
}

/** The folders that a clone of the repository at `root` copies. The data of
 *  the project goes to the project's `.flywheel` folder, wherever it is here. */
export function cloneFolders(root: string, { projectRoot, stateDir }: ProjectFolders): readonly [data: SentFolder, tree: SentFolder] {
  return [{ source: stateDir, path: relative(root, projectStateDir(projectRoot)).split(sep).join("/") }, { source: root, path: "" }]
}

/** The entries of each unit that a clone sends, the unit with the project's
 *  data last. The data goes with the tree, in the project's folder: every
 *  release finds a store there, wherever it keeps the data of its projects, and
 *  the machine's own choice says whether it moves the data to the project's
 *  entry. Data that would change a file of the checkout there goes in a unit of
 *  its own, for the entry. */
export function entriesOfUnits({ tree, data, dataApart }: CloneEntries): readonly (readonly TreeEntry[])[] {
  if (dataApart) return [tree, data]
  const there = new Set(tree.map(({ path }) => path))
  return [[...tree, ...data.filter(({ path }) => !there.has(path))]]
}

/** Whether two entries are the same folder, or have the same content. */
function isSameEntry(left: TreeEntry, right: TreeEntry): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === "directory" || left.source === right.source) return true
  if (left.kind === "link") return readlinkSync(left.source) === readlinkSync(right.source)
  return left.size === right.size && readFileSync(left.source).equals(readFileSync(right.source))
}

/** One walk of a folder. `stays` names what stays here, by its path among the
 *  copied files. */
interface Walk {
  readonly entries: TreeEntry[]
  readonly stays: (path: string) => boolean
}

/** Every entry that a clone of `root` copies: the files as they are on disk,
 *  ignored ones included, with `.git` and the data of `project`. Left
 *  out are folders that a tool rebuilds, macOS metadata, other worktrees,
 *  the state of other projects, and state that belongs to this computer. A
 *  rebuildable folder still gives what Git tracks or would add. A link is
 *  copied as a link, so no entry lies behind one. */
export async function cloneTree(root: string, project: ProjectFolders, run: OwnedCommandRunner, warn: (line: string) => void): Promise<CloneEntries> {
  const [{ path: state }] = cloneFolders(root, project)

  /** `kept` is what Git knows inside the rebuildable folders of the
   *  repository that holds `source`, and `only` is that set inside one. */
  async function visit(walk: Walk, path: string, source: string, kept: ReadonlySet<string> | undefined, only: ReadonlySet<string> | undefined, inGit: boolean): Promise<void> {
    const { entries, stays } = walk
    let names: string[]
    try {
      names = readdirSync(source).sort()
    } catch {
      warn(`${source}: could not read this folder, so it is not copied.`)
      return
    }
    for (const name of names) {
      const child = path === "" ? name : `${path}/${name}`
      const file = join(source, name)
      if (name === ".DS_Store" || name.startsWith("._")) continue
      if (only !== undefined && !only.has(child)) continue
      if (inGit && (child.endsWith(".lock") || /(^|\/)\.git\/worktrees$/.test(child))) continue
      if (stays(child)) continue
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (stat === undefined) continue
      if (stat.isSymbolicLink()) entries.push({ path: child, source: file, kind: "link", size: 0 })
      else if (stat.isFile()) entries.push({ path: child, source: file, kind: "file", size: stat.size })
      else if (stat.isDirectory()) {
        if (name === FLYWHEEL_DIR_NAME && child !== state) continue
        if (isLinkedWorktree(file)) continue
        const rebuilt = !inGit && name !== ".git" && name !== FLYWHEEL_DIR_NAME && PRUNED_DIR_NAMES.includes(name)
        if (rebuilt && (kept === undefined ? !OFTEN_SOURCE.has(name) : !kept.has(child))) continue
        entries.push({ path: child, source: file, kind: "directory", size: 0 })
        if (!inGit && lstatSync(join(file, ".git"), { throwIfNoEntry: false }) !== undefined) await visit(walk, child, file, await keptInRebuilt(file, child, run), undefined, false)
        else await visit(walk, child, file, kept, only ?? (rebuilt ? kept : undefined), inGit || name === ".git")
      }
    }
  }

  const git = existsSync(join(root, ".git"))
  const linked = git && isLinkedWorktree(root)
  const kept = git ? await keptInRebuilt(root, "", run) : undefined
  const tracked = git ? await gitFiles(root, "", ["--cached"], [`:(literal)${state}`], run) : []
  if ((git && kept === undefined) || tracked === undefined) throw new Error(`Git could not list the files of ${root}.`)
  const isInState = (path: string): boolean => path === state || path.startsWith(`${state}/`)
  const trackedPaths = withFolders(tracked, "")
  // Only setup can grant its own source permission to reuse a managed clone.
  const isMarker = (path: string): boolean => /^clone-[a-f0-9]{64}$/.test(path.slice(state.length + 1))
  const tree: Walk = { entries: [], stays: (path) => isInState(path) && (!trackedPaths.has(path) || isMarker(path)) }
  await visit(tree, "", root, kept, undefined, false)
  if (linked) await takeOwnGit(tree, root)
  const data = await dataEntries()
  const inData = new Map(data.map((entry) => [entry.path, entry] as const))
  const fits = (entry: TreeEntry): boolean => {
    const same = inData.get(entry.path)
    return same !== undefined && isSameEntry(entry, same)
  }
  return { tree: tree.entries, data, dataApart: data.length > 0 && tree.entries.some((entry) => isInState(entry.path) && !fits(entry)) }

  async function dataEntries(): Promise<readonly TreeEntry[]> {
    const { stateDir, projectRoot } = project
    const below = (path: string): string => path.slice(state.length + 1)
    const inProject = stateDir === projectStateDir(projectRoot)
    // The settings that a move kept apart can hold keys too. In the project's own folder that path is any file.
    const walk: Walk = { entries: [], stays: (path) => isMarker(path) || ENTRY_FILES.has(below(path)) || isLocalState(below(path)) || (!inProject && isKeptSettings(below(path))) }
    // The repository also rules the data in the project's own folder, and no data elsewhere.
    if (lstatSync(stateDir, { throwIfNoEntry: false })?.isDirectory()) await visit(walk, state, stateDir, inProject ? kept : undefined, undefined, false)
    // A project on another disk has its data in its own folder, and its prompt history beside its settings in its entry.
    const prompts = project.settingsDir === undefined ? [] : fileAt(`${state}/${PROMPT_HISTORY_FILE}`, resolveComposerHistoryPath(project))
    const found = [...walk.entries.filter(({ path }) => !prompts.some((own) => own.path === path)), ...prompts]
    return found.length === 0 && !hasStoreToSend(stateDir) ? [] : [{ path: state, source: stateDir, kind: "directory", size: 0 }, ...found]
  }

  /** A linked worktree has a `.git` file that names this computer's folders.
   *  Its copy is an ordinary clone: the shared repository with this
   *  worktree's own branch and index. */
  async function takeOwnGit(walk: Walk, worktree: string): Promise<void> {
    const own = linkedGitDirectory(worktree)
    if (own === undefined) return
    const { entries: found } = walk
    const common = resolve(own, readFileSync(join(own, "commondir"), "utf8").trim())
    found.splice(found.findIndex(({ path }) => path === ".git"), 1)
    found.push({ path: ".git", source: common, kind: "directory", size: 0 })
    await visit(walk, ".git", common, undefined, undefined, true)
    for (const name of ["HEAD", "index", "ORIG_HEAD", "logs/HEAD"]) {
      const at = found.findIndex(({ path }) => path === `.git/${name}`)
      if (at !== -1) found.splice(at, 1)
      found.push(...fileAt(`.git/${name}`, join(own, name)))
    }
  }
}

/** The entry for the file at `source`, or none where no file is. */
function fileAt(path: string, source: string): readonly TreeEntry[] {
  const stat = statSync(source, { throwIfNoEntry: false })
  return stat?.isFile() ? [{ path, source, kind: "file", size: stat.size }] : []
}

function linkedGitDirectory(folder: string): string | undefined {
  const file = join(folder, ".git")
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined
  const named = /^gitdir: (.+)$/m.exec(readFileSync(file, "utf8"))?.[1]
  // A submodule has such a file too, and its folder is inside `.git/modules`.
  return named !== undefined && existsSync(join(resolve(folder, named), "commondir")) ? resolve(folder, named) : undefined
}

const isLinkedWorktree = (folder: string): boolean => linkedGitDirectory(folder) !== undefined

/** What Git tracks or would add in the rebuildable folders of the repository
 *  at `folder`, with every folder on the way to it, relative to the copied
 *  root, or nothing when Git reads no repository there. Git names a
 *  repository inside this one by its folder alone. */
async function keptInRebuilt(folder: string, prefix: string, run: OwnedCommandRunner): Promise<ReadonlySet<string> | undefined> {
  const names = PRUNED_DIR_NAMES.filter((name) => name !== ".git" && name !== FLYWHEEL_DIR_NAME)
  const files = await gitFiles(folder, prefix, ["--cached", "--others", "--exclude-standard"], names.flatMap((name) => [`:(glob)**/${name}`, `:(glob)**/${name}/**`]), run)
  if (files === undefined) return undefined
  return withFolders(files, prefix)
}

/** `files`, with every folder on the way to each from `top`. */
function withFolders(files: readonly string[], top: string): ReadonlySet<string> {
  const paths = new Set<string>()
  for (const path of files) {
    for (let at = path.replace(/\/$/, ""); at !== top && at !== "." && !paths.has(at); at = dirname(at)) paths.add(at)
  }
  return paths
}

/** The files that `git ls-files` answers for the repository at `folder`,
 *  relative to the copied root, where that repository is at `prefix`. Answers
 *  nothing for a folder that Git cannot read as one: a `.git` entry alone
 *  proves no repository, because a tool such as uv puts an empty one in its
 *  cache. */
async function gitFiles(folder: string, prefix: string, which: readonly string[], pathspecs: readonly string[], run: OwnedCommandRunner): Promise<readonly string[] | undefined> {
  const listed = await run(["git", "-C", folder, "ls-files", ...which, "-z", "--", ...pathspecs], { timeoutMs: 120_000, maxOutputBytes: 256 * 1024 * 1024 })
  if (listed.exitCode !== 0 || listed.stdoutTruncated) return undefined
  return listed.stdout.split("\0").filter(Boolean).map((path) => prefix === "" ? path : `${prefix}/${path}`)
}

/** What `environmentFiles` can send of the copied `entries`, which come from
 *  `folders`: the `.env` files and the files that they name, as far as their own
 *  repository does not track them. So nothing that the copy holds is private
 *  and unlisted. Each file counts by its place on this computer: data from
 *  outside the checkout is not tracked by a repository that tracks the path
 *  where it goes. */
export async function privateFilesOf(entries: readonly TreeEntry[], folders: ReturnType<typeof cloneFolders>, run: OwnedCommandRunner): Promise<ProjectFiles> {
  const [, { source: root }] = folders
  const files = new Set(entries.flatMap(({ source, kind }) => kind === "file" ? [source] : []))
  // The Git folder of a linked worktree is elsewhere, and only the root can be one.
  const repositories = new Set(entries.flatMap(({ path, source }) => basename(path) !== ".git" ? [] : [path === ".git" ? root : dirname(source)]))
  const repositoryOf = (file: string): string | undefined => {
    for (let at = dirname(file); ; at = dirname(at)) {
      if (repositories.has(at)) return at
      if (dirname(at) === at) return undefined
    }
  }
  /** A folder that Git cannot read tracks nothing, so all its .env files are private. */
  const tracked = async (repository: string, pathspecs: readonly string[]): Promise<readonly string[]> =>
    (await gitFiles(repository, "", ["--cached"], pathspecs, run) ?? []).map((path) => join(repository, path))
  const environments = entries.flatMap(({ path, source, kind }) => kind === "file" && /^\.env(\.|$)/.test(basename(path)) && !path.split("/").includes(".git") ? [source] : [])
  const committed = new Set<string>()
  for (const repository of new Set(environments.map(repositoryOf))) {
    if (repository !== undefined) for (const file of await tracked(repository, [":(glob)**/.env", ":(glob)**/.env.*"])) committed.add(file)
  }
  return {
    folders,
    environments: environments.filter((source) => !committed.has(source)),
    async isPrivate(source) {
      if (!files.has(source)) return false
      const repository = repositoryOf(source)
      return repository === undefined || (await tracked(repository, [`:(literal)${relative(repository, source).split(sep).join("/")}`])).length === 0
    },
  }
}

/** What of a data folder is of this computer alone: its processes, their
 *  logs, the work of its agents on cloud machines, and other worktrees. */
const LOCAL_NAMES: ReadonlySet<string> = new Set([OPEN_MARKER, LOG_DIR, SAVED_WORK_DIR, CLOUD_WORK_DIR, "worktrees"])

/** Whether an entry of the project's data folder stays on this computer:
 *  what is of this computer alone, what the machine derives again, and the
 *  store itself, which travels as a snapshot. */
export function isLocalState(path: string): boolean {
  const [top = "", session] = path.split("/")
  return LOCAL_NAMES.has(top) || DATABASE_MEMBERS.some((name) => top.startsWith(name)) || isLock(top) || (top === SESSIONS_DIR && session !== undefined && path === ownerPidRelativePath(session))
}

/** Stages `entries` below `target`. Where the disk can, each file is a clone
 *  that takes no space. An entry that is gone or unreadable is reported. The
 *  copied Git settings lose every credential. */
export async function stageTree(entries: readonly TreeEntry[], target: string, run: OwnedCommandRunner, warn: (line: string) => void): Promise<void> {
  mkdirSync(target, { recursive: true, mode: 0o755 })
  for (const { path, source, kind } of entries) {
    const file = join(target, path)
    try {
      if (kind === "directory") mkdirSync(file, { recursive: true, mode: path.endsWith(FLYWHEEL_DIR_NAME) ? 0o700 : (statSync(source).mode & 0o777) | 0o700 })
      else if (kind === "link") symlinkSync(readlinkSync(source), file)
      else copyFileSync(source, file, constants.COPYFILE_FICLONE)
    } catch (cause) {
      const code = errnoCode(cause)
      if (code === "ENOSPC") throw new Error("This computer has no space for the copy that setup sends. Free some space, then run setup again.", { cause })
      if (code !== "ENOENT") warn(`${source}: could not read it, so it is not copied.`)
    }
  }
  // A submodule or a bare repository has a Git folder with another name. A
  // branch can be named config too, but no folder of branches holds these.
  const held = new Set(entries.map(({ path }) => path))
  for (const { path, source, kind } of entries) {
    const isSettings = kind === "file" && /^config(\.worktree)?$/.test(basename(path)) && ["HEAD", "objects"].every((name) => held.has(posix.join(dirname(path), name)))
    if (isSettings && existsSync(join(target, path))) await removeGitCredentials(join(target, path), source, run)
  }
}

/** Takes the credentials out of the copied Git settings at `file`: the user
 *  part of each web address, each extra request header, and the credential
 *  settings, because the machine signs in for itself. Git reads the file, so
 *  each form that it accepts is found, and the file is written again from
 *  what Git read. No command line holds a setting. */
async function removeGitCredentials(file: string, source: string, run: OwnedCommandRunner): Promise<void> {
  const listed = await run(["git", "config", "--file", file, "--no-includes", "--list", "-z"])
  if (listed.exitCode !== 0 || listed.stdoutTruncated) throw new Error(`Git could not read its settings in ${source}.`)
  const settings = listed.stdout.split("\0").filter(Boolean)
  const withoutUser = (text: string): string => text.replace(/^(\s*https?:\/\/)[^/?#\s]*@/i, "$1")
  let section = ""
  const lines: string[] = []
  let changed = false
  for (const setting of settings) {
    const [key = ""] = setting.split("\n", 1)
    // A setting with no value, which means true, has no line feed.
    const value = key.length === setting.length ? undefined : setting.slice(key.length + 1)
    const [first, last] = [key.indexOf("."), key.lastIndexOf(".")]
    if (/^credential\.|^http\.(.*\.)?extraheader$/.test(key)) {
      changed = true
      continue
    }
    const name = first === last ? undefined : key.slice(first + 1, last)
    const [cleanName, cleanValue] = [name && withoutUser(name), value && withoutUser(value)]
    changed ||= cleanName !== name || cleanValue !== value
    const header = `[${key.slice(0, first)}${cleanName === undefined ? "" : ` "${cleanName.replace(/["\\]/g, "\\$&")}"`}]`
    if (header !== section) lines.push(header)
    section = header
    lines.push(`\t${key.slice(last + 1)}${cleanValue === undefined ? "" : ` = "${cleanValue.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\t", "\\t").replaceAll("\b", "\\b")}"`}`)
  }
  if (changed) writeFileSync(file, `${lines.join("\n")}\n`)
}
