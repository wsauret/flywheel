import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"

import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"
import { FLYWHEEL_DIR_NAME, type StartupDirectories } from "../../../../../infra/platform/files/directory-authorities.js"
import { accountEventStoreDbFile, resolveEventStoreDbFile } from "../../../../../infra/platform/files/paths.js"
import { errnoCode } from "../../../../../infra/platform/files/system-error.js"
import { isRecord } from "../../../../../infra/guards/record.js"
import { snapshotEventStore } from "../../../../../infra/substrate/store/event-store-snapshot.js"
import type { EventStoreReadSurface } from "../../../../../infra/substrate/store/event-store-types.js"
import { openReadonlyEventReader } from "../../../../../infra/substrate/store/sqlite-event-store.js"
import { WORKFLOW_RUN_FACT_TYPES } from "../../../../../workflows/run/run-facts.js"
import { PRUNED_DIR_NAMES } from "../../../../agent-runtime/tools/search/search-rules.js"
import { parseAccountProjectFact } from "../../../../app-service/account/account-project-facts.js"
import type { ProjectFiles } from "../machine-files.js"

/** What a clone reads of this computer. It never writes, migrates or locks
 *  the account's or a project's own state, which another release can serve at
 *  the same moment. */

export interface LocalProject {
  readonly root: string
  readonly label: string
}

/** This computer's projects, the last used one first. */
export async function localProjects({ userDataRoot, accountHome }: StartupDirectories): Promise<readonly LocalProject[]> {
  const store = accountEventStoreDbFile(userDataRoot)
  if (!existsSync(store)) return []
  const known = new Map<string, LocalProject & { readonly usedAt: number }>()
  await readStore(store, (reader) => {
    for (const fact of reader.read({ aggregateId: "account-project-registry", types: ["account.project.registration.updated"] })) {
      const { payload } = parseAccountProjectFact({ type: fact.type, version: fact.version, actor: fact.actor, payload: fact.payload })
      if (payload.status === "known") known.set(payload.projectRoot, { root: payload.projectRoot, label: payload.label, usedAt: payload.lastAttachedAt })
      else known.delete(payload.projectRoot)
    }
  })
  return [...known.values()]
    .filter(({ root }) => root !== accountHome && existsSync(root))
    .sort((left, right) => right.usedAt - left.usedAt)
    .map(({ root, label }) => ({ root, label }))
}

/** The ids of the auth profiles that the project's chats and workflow runs
 *  use, as far as they name one. */
export async function chatProfiles(projectRoot: string): Promise<ReadonlySet<string>> {
  const profiles = new Set<string>()
  const store = resolveEventStoreDbFile(projectRoot)
  if (!existsSync(store)) return profiles
  await readStore(store, (reader) => {
    for (const { payload } of reader.read({ types: ["session.created", "session.auth.profile.selected", ...WORKFLOW_RUN_FACT_TYPES] })) {
      const id = isRecord(payload.settings) ? payload.settings.authProfileId : payload.authProfileId
      if (typeof id === "string") profiles.add(id.toLowerCase())
    }
  })
  return profiles
}

/** Reads a store of this computer. SQLite cannot open one that was left in
 *  WAL mode with no log unless it may write, so that one is read from a copy. */
async function readStore(file: string, read: (reader: EventStoreReadSurface) => void): Promise<void> {
  const readFrom = (path: string): void => {
    const reader = openReadonlyEventReader(path)
    try { read(reader) } finally { reader.close() }
  }
  if (existsSync(`${file}-wal`)) return readFrom(file)
  const directory = mkdtempSync(join(tmpdir(), "flywheel-read-"))
  try {
    const copy = join(directory, "store.sqlite")
    await snapshotEventStore(file, copy)
    readFrom(copy)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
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

/** Every entry of `root` that a clone copies: the files as they are on disk,
 *  ignored ones included, with `.git` and the state of `projectRoot`. Left
 *  out are folders that a tool rebuilds, macOS metadata, other worktrees,
 *  the state of other projects, and state that belongs to this computer. A
 *  rebuildable folder still gives what Git tracks or would add. A link is
 *  copied as a link, so no entry lies behind one. */
export async function cloneTree(root: string, projectRoot: string, run: OwnedCommandRunner, warn: (line: string) => void): Promise<readonly TreeEntry[]> {
  const entries: TreeEntry[] = []
  const state = relative(root, join(projectRoot, FLYWHEEL_DIR_NAME)).split(sep).join("/")

  /** `kept` is what Git knows inside the rebuildable folders of the
   *  repository that holds `source`, and `only` is that set inside one. */
  async function visit(path: string, source: string, kept: ReadonlySet<string> | undefined, only: ReadonlySet<string> | undefined, inGit: boolean): Promise<void> {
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
      if (child.startsWith(`${state}/`) && isLocalState(child.slice(state.length + 1))) continue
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
        if (!inGit && lstatSync(join(file, ".git"), { throwIfNoEntry: false }) !== undefined) await visit(child, file, await keptInRebuilt(file, child, run), undefined, false)
        else await visit(child, file, kept, only ?? (rebuilt ? kept : undefined), inGit || name === ".git")
      }
    }
  }

  const git = existsSync(join(root, ".git"))
  const linked = git && isLinkedWorktree(root)
  const kept = git ? await keptInRebuilt(root, "", run) : undefined
  if (git && kept === undefined) throw new Error(`Git could not list the files of ${root}.`)
  await visit("", root, kept, undefined, false)
  return linked ? withOwnGit(entries, root, visitInto) : entries

  async function visitInto(folder: string): Promise<void> { await visit(".git", folder, undefined, undefined, true) }

  /** A linked worktree has a `.git` file that names this computer's folders.
   *  Its copy is an ordinary clone: the shared repository with this
   *  worktree's own branch and index. */
  async function withOwnGit(found: TreeEntry[], worktree: string, add: (folder: string) => Promise<void>): Promise<readonly TreeEntry[]> {
    const own = linkedGitDirectory(worktree)
    if (own === undefined) return found
    const common = resolve(own, readFileSync(join(own, "commondir"), "utf8").trim())
    found.splice(found.findIndex(({ path }) => path === ".git"), 1)
    found.push({ path: ".git", source: common, kind: "directory", size: 0 })
    await add(common)
    for (const name of ["HEAD", "index", "ORIG_HEAD", "logs/HEAD"]) {
      const source = join(own, name)
      const at = found.findIndex(({ path }) => path === `.git/${name}`)
      if (at !== -1) found.splice(at, 1)
      if (existsSync(source)) found.push({ path: `.git/${name}`, source, kind: "file", size: statSync(source).size })
    }
    return found
  }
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
  const kept = new Set<string>()
  for (const path of files) {
    for (let at = path.replace(/\/$/, ""); at !== prefix && at !== "." && !kept.has(at); at = dirname(at)) kept.add(at)
  }
  return kept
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

/** What `environmentFiles` can send of the copied tree at `root`: the `.env`
 *  files and the named files among `entries` that their own repository does
 *  not track. So nothing that the tree holds is private and unlisted. */
export async function privateFilesOf(entries: readonly TreeEntry[], root: string, run: OwnedCommandRunner): Promise<ProjectFiles> {
  const files = new Set(entries.flatMap(({ path, kind }) => kind === "file" ? [path] : []))
  const repositories = new Set(entries.flatMap(({ path }) => basename(path) === ".git" ? [dirname(path)] : []))
  const repositoryOf = (path: string): string | undefined => {
    for (let at = dirname(path); ; at = dirname(at)) {
      if (repositories.has(at)) return at
      if (at === ".") return undefined
    }
  }
  // A folder that Git cannot read tracks nothing, so all its .env files are private.
  const tracked = async (repository: string, pathspecs: readonly string[]) => await gitFiles(join(root, repository), repository === "." ? "" : repository, ["--cached"], pathspecs, run) ?? []
  const environments = [...files].filter((path) => /^\.env(\.|$)/.test(basename(path)) && !path.split("/").includes(".git"))
  const committed = new Set<string>()
  for (const repository of new Set(environments.map(repositoryOf))) {
    if (repository !== undefined) for (const path of await tracked(repository, [":(glob)**/.env", ":(glob)**/.env.*"])) committed.add(path)
  }
  return {
    environments: environments.filter((path) => !committed.has(path)),
    async isPrivate(path) {
      if (!files.has(path)) return false
      const repository = repositoryOf(path)
      return repository === undefined || (await tracked(repository, [`:(literal)${relative(repository, path)}`])).length === 0
    },
  }
}

/** Whether an entry of the project's state folder stays on this computer:
 *  what the machine derives again, what names this computer's processes, and
 *  the store itself, which travels as a snapshot. */
export function isLocalState(path: string): boolean {
  const [top = ""] = path.split("/")
  return /^(conversation-search|session-summary|projection-folds|flywheel)\.sqlite/.test(top)
    || top === "project-serving.open" || top === "log" || top === "worktrees" || top.includes(".lock")
    || /^sessions\/[^/]+\/owner\.pid$/.test(path)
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
    const isSettings = kind === "file" && /^config(\.worktree)?$/.test(basename(path)) && ["HEAD", "objects"].every((name) => held.has(join(dirname(path), name)))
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
