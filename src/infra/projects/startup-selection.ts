import { dirname, join } from "node:path"

import { canonicalAccountHome, canonicalDirectory, containingRepositoryRoot, directoryExists, environmentAccountHome, type EnvironmentVariables, type StartupDirectories } from "../platform/files/directory-authorities.js"
import { FLYWHEEL_DIR_NAME, type ProjectStateDir } from "../platform/files/project-state-directory.js"
import { foldersAt } from "./project-place.js"
import { projectLookup, type ProjectLookup } from "./project-records.js"

export interface StartupDirectorySelection {
  /** Value of the global `--project-root` option, absent when not given. */
  readonly projectRootOption?: string
  /** The folder that this run named for the data of its project
   *  (PI-AGENT-210). The run then reads no record of the account, so a folder
   *  that only a record names as a project is none for it. */
  readonly namedDataDir?: ProjectStateDir
  readonly env: EnvironmentVariables
  /** Directory the process started in. */
  readonly cwd: string
  /** Account home. Redirected by tests and sandboxed runs through `HOME`. */
  readonly home?: string
  /** Whether the run opens the project it selects, as a terminal, a
   *  headless run, and `flywheel web` do. Such a run refuses the account home
   *  unless an exact selection names it. */
  readonly opensProject?: boolean
}

/** The project that a start selected. */
export interface SelectedProject {
  readonly directories: StartupDirectories
  /** The records that the selection read. An open that follows at once shares
   *  them, so that the start reads the record of its project once. */
  readonly projects: ProjectLookup
}

export type StartupDirectoryFallback = "git-root" | "starting-directory"

export interface StartupDirectoryFallbackCandidate {
  readonly kind: StartupDirectoryFallback
  readonly path: string
}

/** Chooses between the fallback candidates. A chooser may offer one more
 *  answer, `Other`, that names no directory here, such as a project on
 *  another machine; the selection then returns that answer unchanged. */
export type StartupDirectoryChooser<Other extends string = never> = (
  candidates: readonly StartupDirectoryFallbackCandidate[],
) => Promise<StartupDirectoryFallback | Other>

/** A run that opens a project was started in the account home, which is no
 *  project unless an exact selection names it. */
export class AccountHomeRefusal extends Error {
  constructor(readonly accountHome: string) {
    super(`Flywheel can't use your home folder (${accountHome}) as a project, because its ${FLYWHEEL_DIR_NAME} folder holds your global settings. To start a new project, run flywheel in any other folder.`)
    this.name = "AccountHomeRefusal"
  }
}

interface StartupDirectoryDiscovery {
  readonly selection: StartupDirectorySelection
  readonly accountHome: string
  readonly executionCwd: string
  readonly projects: ProjectLookup
  readonly selectedProjectRoot?: string
  readonly fallbackCandidates: readonly StartupDirectoryFallbackCandidate[]
}

/** What a run that named its data folder knows of the account's projects. */
const NO_RECORDS: ProjectLookup = { projectAt: () => undefined, isKnown: () => false, all: () => [] }

const recordsFor = ({ namedDataDir }: StartupDirectorySelection, accountHome: string): ProjectLookup =>
  namedDataDir === undefined ? projectLookup(join(accountHome, FLYWHEEL_DIR_NAME)) : NO_RECORDS

/** Discovery never takes the account home as a project by itself: its
 *  `.flywheel` is the account data root, not a project's state directory, and
 *  a home that is a repository is no fallback while the starting directory
 *  is another one. Only a launch at the home itself reaches it, and a run that
 *  opens a project refuses it there. */
function discoverStartupDirectories(selection: StartupDirectorySelection): StartupDirectoryDiscovery {
  const accountHome = selection.home ? canonicalAccountHome(selection.home) : environmentAccountHome(selection.env)
  const executionCwd = canonicalDirectory(selection.cwd, "starting directory")
  const projects = recordsFor(selection, accountHome)
  const explicit = selection.projectRootOption ?? emptyToUndefined(selection.env.FLYWHEEL_PROJECT_ROOT)
  if (explicit !== undefined) {
    return {
      selection,
      accountHome,
      executionCwd,
      projects,
      selectedProjectRoot: canonicalDirectory(explicit, "project directory"),
      fallbackCandidates: [],
    }
  }

  const gitRoot = containingRepositoryRoot(executionCwd) ?? executionCwd
  const folders = foldersUpTo(executionCwd, gitRoot).filter((folder) => folder !== accountHome)
  // Every record is read only when no folder is known by its state folder, its name, or the index of the folders.
  const selectedProjectRoot = folders.find((current) => directoryExists(join(current, FLYWHEEL_DIR_NAME)) || projects.isKnown(current))
    ?? folders.find((current) => projects.projectAt(current) !== undefined)
  if (selectedProjectRoot !== undefined) return { selection, accountHome, executionCwd, projects, selectedProjectRoot, fallbackCandidates: [] }

  const fallbackCandidates: StartupDirectoryFallbackCandidate[] = []
  if (gitRoot !== accountHome || executionCwd === gitRoot) fallbackCandidates.push({ kind: "git-root", path: gitRoot })
  if (executionCwd !== gitRoot) fallbackCandidates.push({ kind: "starting-directory", path: executionCwd })
  if (selection.opensProject === true && fallbackCandidates.length === 1 && fallbackCandidates[0]?.path === accountHome) {
    throw new AccountHomeRefusal(accountHome)
  }
  return { selection, accountHome, executionCwd, projects, fallbackCandidates }
}

/** `start` and each folder above it, up to and with `top`. */
function foldersUpTo(start: string, top: string): readonly string[] {
  return start === top ? [start] : [start, ...foldersUpTo(dirname(start), top)]
}

function publishProject({ selection: { namedDataDir }, accountHome, executionCwd, projects }: Pick<StartupDirectoryDiscovery, "selection" | "accountHome" | "executionCwd" | "projects">, projectRoot: string): SelectedProject {
  const userDataRoot = join(accountHome, FLYWHEEL_DIR_NAME)
  return {
    directories: {
      userDataRoot,
      accountHome,
      ...(namedDataDir === undefined ? foldersAt(userDataRoot, projectRoot, projects) : { projectRoot, stateDir: namedDataDir, settingsDir: namedDataDir, namesData: true }),
      executionCwd,
    },
    projects,
  }
}

/** Select the project of a start synchronously without user interaction.
 * Explicit configuration, an established `.flywheel` directory, and a folder
 * that this machine knows as a project are exact (PI-INTERACTION-068).
 * Otherwise the nearest Git root owns state, or the starting directory when
 * outside a repository. */
export function selectStartupProject(selection: StartupDirectorySelection): SelectedProject {
  const discovery = discoverStartupDirectories(selection)
  const projectRoot = discovery.selectedProjectRoot ?? discovery.fallbackCandidates[0]?.path
  if (projectRoot === undefined) throw new Error("startup directory discovery produced no project root")
  return publishProject(discovery, projectRoot)
}

/** The directory authorities of `selectStartupProject`, for a run that does not open the project itself. */
export function selectStartupDirectories(selection: StartupDirectorySelection): StartupDirectories {
  return selectStartupProject(selection).directories
}

/** Select the project of a start with a semantic chooser for an unestablished
 * project. The chooser runs only when discovery yields two distinct fallback
 * candidates. Its rejection, and an answer that names no directory here, are
 * returned unchanged. */
export async function selectInteractiveStartupProject<Other extends string = never>(
  selection: StartupDirectorySelection,
  chooser: StartupDirectoryChooser<NoInfer<Other>>,
): Promise<SelectedProject | Other> {
  const discovery = discoverStartupDirectories(selection)
  if (discovery.selectedProjectRoot !== undefined) {
    return publishProject(discovery, discovery.selectedProjectRoot)
  }

  const onlyCandidate = discovery.fallbackCandidates.length === 1 ? discovery.fallbackCandidates[0] : undefined
  if (onlyCandidate !== undefined) return publishProject(discovery, onlyCandidate.path)

  const choice = await chooser(discovery.fallbackCandidates)
  if (choice !== "git-root" && choice !== "starting-directory") return choice
  const candidate = discovery.fallbackCandidates.find(({ kind }) => kind === choice)
  if (candidate === undefined) throw new Error(`Project selection returned unknown choice: ${choice}`)
  // The person can take any time to answer, and another process can write the records meanwhile.
  const projects = recordsFor(selection, discovery.accountHome)
  return publishProject({ ...discovery, projects }, candidate.path)
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value
}
