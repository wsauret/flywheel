import { existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path, { dirname, resolve } from "node:path"
import { containingGitEntry } from "../git-metadata.js"
import { projectStateDir, type ProjectSettingsDir, type ProjectStateDir } from "./project-state-directory.js"

/** The startup directory metadata of one Flywheel process (ARCH-DIRECTORIES-001,
 * ARCH-DIRECTORIES-003). Root authorities do not substitute for each other. */
export interface StartupDirectories {
  /** Final account-global data directory: `<account home>/.flywheel`. */
  readonly userDataRoot: string
  /** Account home `userDataRoot` was derived from. Startup input carried
   *  forward, not a fourth authority: the only production paths that read it
   *  are the account paths that live outside `userDataRoot`, which are the
   *  cross-harness `~/.agents` directory, the platform font directories, and
   *  the home prefix the TUI abbreviates. */
  readonly accountHome: string
  /** Canonical directory that identifies the project. */
  readonly projectRoot: string
  /** The data folder of the project, which owns its durable and definitional state. */
  readonly stateDir: ProjectStateDir
  /** The project's entry while it holds the settings and the prompt history of
   *  the project. Absent while they are where v0.1.7 reads them: in the tables
   *  of the account's file, and in the data folder. */
  readonly settingsDir?: ProjectSettingsDir
  /** The run named `stateDir` itself (PI-AGENT-210). No record of the account
   *  then says anything about this project, and nothing moves its data. */
  readonly namesData?: true
  /** Canonical directory a session created by this command executes in. */
  readonly executionCwd: string
}

/** The account-global directory inputs one Flywheel process publishes at
 *  startup: the final `userDataRoot` every account-global path derives from,
 *  and the account home the few account paths outside it derive from. A
 *  consumer of account state receives this, so `StartupDirectories` itself is
 *  assignable wherever it is required. */
export type AccountDirectories = Pick<StartupDirectories, "userDataRoot" | "accountHome">

/** The folders of one project: its root, its data folder, whether the run named
 *  that one, and where its own settings are. A consumer that needs only the
 *  data folder takes only `stateDir`. */
export type ProjectFolders = Pick<StartupDirectories, "projectRoot" | "stateDir" | "settingsDir" | "namesData">

/** The directory authorities a project-scoped consumer receives: the folders
 *  of the project, plus the account-global inputs. Startup publishes every
 *  value, so `StartupDirectories` is assignable wherever this is required and
 *  nothing downstream looks a directory up again. */
export type ProjectDirectories = AccountDirectories & ProjectFolders

export interface EnvironmentVariables { readonly [name: string]: string | undefined }

/** The directories of a project whose data is in its own folder, for a
 *  composition that keeps no entry of the project. Its sessions start at the
 *  project root, so the project root is the execution directory, never the
 *  service's own starting directory. */
export function accountProjectDirectories(account: AccountDirectories, projectRoot: string): StartupDirectories {
  return {
    userDataRoot: account.userDataRoot,
    accountHome: account.accountHome,
    projectRoot,
    stateDir: projectStateDir(projectRoot),
    executionCwd: projectRoot,
  }
}

/** Nearest ancestor of `startDir` holding a `.git` entry, or undefined
 *  outside a repository. A worktree or submodule marks its root with a `.git`
 *  file rather than a directory, so both count. */
export function containingRepositoryRoot(startDir: string): string | undefined {
  const entry = containingGitEntry(startDir)
  return entry === undefined ? undefined : canonicalDirectory(dirname(entry), "repository directory")
}

/** The account home, canonicalized once so every account path below it is
 *  derived from a path with no symlinked component of its own. A home that is not
 *  there yet is only resolved: the first account write creates it, and every
 *  Flywheel-owned component below it is admitted without following a link when it
 *  is created (see private-path.ts and descriptor-directory.ts). Two processes
 *  that name the same home therefore compare equal in this form. */
export function canonicalAccountHome(home: string): string {
  const absolute = resolve(home)
  return existsSync(absolute) ? canonicalDirectory(absolute, "account home") : absolute
}

/** The account home an environment names when no option selects one: HOME,
 *  or the system's home directory when HOME is empty. */
export function environmentAccountHome(env: EnvironmentVariables): string {
  return canonicalAccountHome(env.HOME || homedir())
}

/** A directory selection is only ever a path: characters a shell would treat as
 *  syntax are ordinary name bytes here. Existence and directory type are the
 *  whole contract. */
export function canonicalDirectory(requested: string, label: string): string {
  const absolute = resolve(requested)
  // A missing path is the whole story, so it names no system error; any
  // other failure keeps the system error that explains it.
  if (!existsSync(absolute)) throw new Error(`${label} does not exist: ${absolute}`)
  let canonical: string
  try {
    canonical = realpathSync(absolute)
  } catch (cause) {
    throw new Error(`${label} cannot be opened: ${absolute}`, { cause })
  }
  if (!statSync(canonical).isDirectory()) throw new Error(`${label} is not a directory: ${absolute}`)
  return canonical
}

export function resolveExecutionDirectoryInput(
  parentExecutionCwd: string,
  requested: string,
  pathApi: Pick<typeof path, "isAbsolute" | "resolve" | "win32"> = path,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    if (/^[A-Za-z]:(?![\\/])/.test(requested)) throw new Error("Windows drive-relative execution directories are not supported")
    if (/^[\\/](?![\\/])/.test(requested)) throw new Error("Windows rooted execution directories must include a drive")
    return pathApi.win32.resolve(parentExecutionCwd, requested)
  }
  return pathApi.isAbsolute(requested) ? pathApi.resolve(requested) : pathApi.resolve(parentExecutionCwd, requested)
}

/** Whether a recorded directory authority still names a usable directory.
 *  Same contract as canonicalDirectory, reported as a boolean for callers that
 *  mark or repair stale recorded values instead of failing. */
export function directoryExists(requested: string): boolean {
  try {
    canonicalDirectory(requested, "directory")
    return true
  } catch {
    return false
  }
}
