/** Whether the store in a project's folder, or in a data folder that a run
 *  named, came with a repository. Flywheel takes no chats from a repository
 *  (PI-INTERACTION-280), so a store that Git tracks is never read, moved, or
 *  changed. Where no Git can say, the store is the person's own, as in every
 *  release before the entries, and it stays where it is. */

import { existsSync, statSync } from "node:fs"
import { basename, join } from "node:path"

import { Log } from "../../../infra/diagnostics/log.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { resolveEventStoreDbFile } from "../../../infra/platform/files/paths.js"
import type { StartupDirectories } from "../../../infra/platform/files/directory-authorities.js"
import { projectStateDir, type ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { containingGitEntry, readGitMetadata } from "../../../infra/platform/git-metadata.js"
import { changeProject, fileIdentity, projectOfFolder, type RecordedProject } from "../../../infra/projects/project-records.js"
import { holdsStore, projectDirectories } from "../../../infra/projects/project-place.js"
import { EVENT_STORE_MEMBER, withSideFiles } from "../../workspace-state/store-files.js"

const log = Log.create({ service: "project-place" })

/** A data folder, and from where Git is asked about it. */
interface JudgedFolder {
  readonly stateDir: ProjectStateDir
  /** The folder that holds the data folder, or the data folder itself. */
  readonly checkout: string
}

const inProject = (projectRoot: string): JudgedFolder => ({ stateDir: projectStateDir(projectRoot), checkout: projectRoot })

/** Git is asked in the folder itself, which can be the top of a checkout. */
const namedByRun = (stateDir: ProjectStateDir): JudgedFolder => ({ stateDir, checkout: stateDir })

/** The files that Git tracks in a data folder, as POSIX paths below it, or
 *  undefined when no Git can say: none runs here, or it refuses the folder.
 *  Throws when Git finds a fault in the repository, because nobody may then
 *  take a store for one of the person. */
async function trackedFiles({ stateDir, checkout }: JudgedFolder, run: OwnedCommandRunner): Promise<readonly string[] | undefined> {
  if (containingGitEntry(checkout) === undefined) return []
  const prefix = stateDir === checkout ? "" : `${basename(stateDir)}/`
  // Git refuses the folder of another owner, because the configuration there can name programs. Of those, this command
  // runs the file monitor only.
  const trust = ["-c", "safe.directory=*", "-c", "core.fsmonitor=false"]
  const { exitCode, stdout, stdoutTruncated, stderr, timedOut } = await run(["git", "-C", checkout, ...trust, "ls-files", "-z", "--", `./${prefix}`], { env: { ...process.env, LC_ALL: "C" }, timeoutMs: 120_000, maxOutputBytes: 64 * 1024 * 1024 })
  if (exitCode === 0 && !stdoutTruncated) return stdout.split("\0").flatMap((path) => path === "" ? [] : [path.slice(prefix.length)])
  // A `.git` entry alone proves no repository.
  if (stderr.includes("not a git repository")) return []
  // Git itself fails with 128 or more. A lower code is of a launch without a program, or of the macOS stand-in for Git.
  const noGitRan = !timedOut && exitCode !== null && exitCode > 0 && exitCode < 128
  // Git 2.35.2 to 2.37 takes `safe.directory` from no command line.
  if (noGitRan || /dubious ownership|owned by someone else/.test(stderr)) return undefined
  throw new Error(`Git did not say which files of ${checkout} it tracks: ${stderr.trim() || `exit ${exitCode}`}`)
}

/** Whether the store or a side file of it, which SQLite would read with it, is among the tracked files. */
const holdTheStore = (tracked: readonly string[]): boolean => withSideFiles(EVENT_STORE_MEMBER).some((name) => tracked.includes(name))

interface IndexLock {
  readonly file: string
  readonly identity: string | undefined
  readonly heldSince: number
}

/** The lock that Git holds while it changes the files of a checkout. It writes
 *  the files first and names them in its index last. */
function indexLock(checkout: string): IndexLock | undefined {
  const gitEntry = containingGitEntry(checkout)
  const metadata = gitEntry === undefined ? undefined : readGitMetadata(gitEntry)
  if (metadata === undefined) return undefined
  const file = join(metadata.gitDir, "index.lock")
  const stats = statSync(file, { throwIfNoEntry: false })
  return stats && { file, identity: fileIdentity(file), heldSince: stats.birthtimeMs }
}

/** Whether the store was there before Git took the lock, so that the checkout
 *  that holds the lock did not bring it. Answers false when the times do not
 *  prove it: on a file system without birth times, and on Windows also for a
 *  store that somebody wrote to since. */
function isOlderThan(storeFile: string, { heldSince }: IndexLock): boolean {
  const store = statSync(storeFile, { throwIfNoEntry: false })
  // A birth time of 0 is of a file system that keeps none.
  if (store === undefined || store.birthtimeMs === 0) return false
  // A checkout deletes an ignored store and makes the tracked one under the same name. Windows then gives the new file the
  // birth time of the deleted one, so there only the last write is never too early.
  return (process.platform === "win32" ? store.mtimeMs : store.birthtimeMs) < heldSince
}

interface GitAnswer {
  /** As `trackedFiles` answers. Absent when no Git can say. */
  readonly tracked?: readonly string[]
  /** Why files may be tracked that `tracked` does not name. */
  readonly doubt?: string
}

/** Asks Git about a data folder, and names the store file that the answer is
 *  for. Throws while a checkout can have brought that file and Git does not name
 *  it yet. `own` is a file that Git judged before. It counts whatever its times
 *  say, because a file in its place has another identity. */
async function askGit(folder: JudgedFolder, run: OwnedCommandRunner, own?: string): Promise<GitAnswer & { readonly file: string | undefined }> {
  const { checkout } = folder
  const store = resolveEventStoreDbFile(folder.stateDir)
  for (;;) {
    // The file comes first: a checkout that brought it still has the lock then, or its index names the file.
    const file = fileIdentity(store)
    const lock = indexLock(checkout)
    const tracked = await trackedFiles(folder, run)
    // An open of another process moved the store meanwhile, or a checkout ended: only the next answer is about what is there now.
    if (fileIdentity(store) !== file || (lock !== undefined && fileIdentity(lock.file) !== lock.identity)) continue
    if (tracked === undefined) return { file, doubt: "no Git can say which files it tracks" }
    if (lock === undefined) return { file, tracked }
    if (file !== undefined && file !== own && !holdTheStore(tracked) && !isOlderThan(store, lock)) {
      throw new Error(`Git changes the files of ${checkout} now, so Flywheel cannot tell whether the repository brought the store there. Try again when Git is done. If no Git runs, delete ${lock.file}.`)
    }
    return { file, tracked, doubt: "Git changes the files of the project now" }
  }
}

/** The project with the answer for the store that its folder has now. The record
 *  keeps the answer, so Git runs once for each store file, and again after an
 *  answer from while Git changed the files. Where no Git can say, the last
 *  answer stays, and a project without one uses its store as its own. */
export async function checkedStore(userDataRoot: string, project: RecordedProject, run: OwnedCommandRunner, hasStore = holdsStore(projectStateDir(project.root))): Promise<RecordedProject> {
  const file = hasStore ? fileIdentity(resolveEventStoreDbFile(projectStateDir(project.root))) : undefined
  return file === undefined || (project.checkedStore?.file === file && !project.checkedStore.provisional) ? project : (await checkedFolder(userDataRoot, project, run)).project
}

/** Asks Git about the project's `.flywheel` folder as it is now, for a caller
 *  that is about to change it. The answer that the record keeps does not show a
 *  `git add` that came after it, because the store file is then the same. */
export async function checkedFolder(userDataRoot: string, project: RecordedProject, run: OwnedCommandRunner): Promise<GitAnswer & { readonly project: RecordedProject }> {
  const { file, ...answer } = await askGit(inProject(project.root), run, project.checkedStore?.tracked === false ? project.checkedStore.file : undefined)
  if (answer.tracked === undefined) log.debug("no Git says whether a repository brought the store of a project; the last answer counts", { projectRoot: project.root, tracked: project.checkedStore?.tracked })
  if (file === undefined || answer.tracked === undefined) return { ...answer, project }
  const tracked = holdTheStore(answer.tracked)
  // While Git changes the files, that it does not name the store is no lasting answer.
  const judged: Pick<RecordedProject, "checkedStore"> = { checkedStore: { file, tracked, ...(answer.doubt !== undefined && !tracked ? { provisional: true } : {}) } }
  if (tracked) log.info("the project's folder holds a store that Git tracks; it is not used", { projectRoot: project.root })
  return { ...answer, project: changeProject(userDataRoot, project.id, (record) => ({ ...record, ...judged })) ?? { ...project, ...judged } }
}

/** The directories for a command that reads the project without an open. Refuses
 *  a tracked store in a folder that no entry knows, which has no other data. For
 *  a run that named its data folder, it refuses one there and reads no record. */
export async function readableDirectories(directories: StartupDirectories, run: OwnedCommandRunner): Promise<StartupDirectories> {
  const { userDataRoot, projectRoot, stateDir, executionCwd, namesData } = directories
  if (namesData) {
    if (withSideFiles(resolveEventStoreDbFile(stateDir)).some((file) => existsSync(file))) await refuseTracked(namedByRun(stateDir), run)
    return directories
  }
  if (stateDir === userDataRoot || stateDir !== projectStateDir(projectRoot) || !holdsStore(stateDir)) return directories
  const project = projectOfFolder(userDataRoot, projectRoot)
  if (project !== undefined) return { ...projectDirectories(directories, await checkedStore(userDataRoot, project, run)), executionCwd }
  await refuseTracked(inProject(projectRoot), run)
  return directories
}

async function refuseTracked(folder: JudgedFolder, run: OwnedCommandRunner): Promise<void> {
  const { tracked } = await askGit(folder, run)
  if (tracked !== undefined && holdTheStore(tracked)) throw new Error(`The store in ${folder.stateDir} came with the repository, and Flywheel reads no sessions from a repository.`)
}
