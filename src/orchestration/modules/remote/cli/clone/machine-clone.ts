import { createHash } from "node:crypto"
import { existsSync, mkdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, sep } from "node:path"

import { Log } from "../../../../../infra/diagnostics/log.js"
import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"
import type { AccountDirectories, ProjectFolders, StartupDirectories } from "../../../../../infra/platform/files/directory-authorities.js"
import { FLYWHEEL_DIR_NAME, projectEntryDir, projectStateDir } from "../../../../../infra/platform/files/project-state-directory.js"
import { accountProjectsDir, projectSettingsFile, resolveEventStoreDbFile } from "../../../../../infra/platform/files/paths.js"
import { fileIdentity, projectOfFolder } from "../../../../../infra/projects/project-records.js"
import { foldersAt, holdsStore } from "../../../../../infra/projects/project-place.js"
import { snapshotEventStore } from "../../../../../infra/substrate/store/event-store-snapshot.js"
import { formatStorageBytes } from "../../../../../protocol/store-reclaim.js"
import type { AuthProfileResolution } from "../../../../auth/auth-profile-manager.js"
import type { KnownProject } from "../../../../app-service/account/known/known-projects.js"
import { settleClonedProjectState } from "../../../../app-service/project-state/worker/cloned-project-state.js"
import { withStoreHeld } from "../../../../workspace-state/project-state-lease.js"
import { EVENT_STORE_MEMBER } from "../../../../workspace-state/store-files.js"
import { prepareWorkspaceState } from "../../../../workspace-state/workspace-state.js"
import { chatProfiles, cloneFolders, cloneRoot, cloneTree, entriesOfUnits, hasStoreToSend, isLocalState, privateFilesOf, stageTree } from "./clone-source.js"
import type { MachineAccount, SentAccountProfile } from "../account/machine-account.js"
import { removeExpired, removeExport, sealExport, stagedUnit, startExport, type SealedExport, type TransferUnit } from "./machine-export.js"
import { accountFiles, environmentFiles, flywheelFiles, machinePath, placeAmong, type SetupItem } from "../machine-files.js"

const log = Log.create({ service: "machine-clone" })

/** A clone of one local project and the account around it (PI-REMOTE-047),
 *  as the person approves it before anything leaves this computer. */
export interface ClonePlan {
  readonly project: KnownProject
  /** Refuse a path that no longer names the selected project. */
  readonly checkSource: () => void
  /** The folders of the project on this computer. */
  readonly folders: ProjectFolders
  /** The copied folder: the project's repository, or the project itself. */
  readonly root: string
  /** Where that folder and the project go on the machine. */
  readonly target: { readonly home: string; readonly root: string; readonly project: string }
  /** The machine has something at that place already, which stays as it is. */
  readonly occupied: boolean
  readonly sourceMarker?: string
  /** In the order they are sent. The last one is the default there. */
  readonly profiles: readonly SentAccountProfile[]
  /** The private files to show, by their path on this computer. A continued
   *  copy names those that it was made with. No other one is ever sent. */
  readonly privatePaths: readonly string[]
  /** The project's folder holds sessions of another Flywheel that did not join the project yet. They stay here. */
  readonly sessionsWait: boolean
  /** The data goes apart from the checkout, which only a machine that `takesDataApart` can place. */
  readonly dataApart: boolean
  /** Whether the private files are sent. */
  readonly sendsPrivate: boolean
  readonly accountItems: readonly SetupItem[]
  readonly bytes: number
}

/** What `AuthProfileManager` answers about one project. */
export type ProjectProfiles = Pick<AuthProfileResolution, "id" | "availableProfiles" | "retirements">

interface PlanInput {
  readonly directories: StartupDirectories
  readonly runCommand: OwnedCommandRunner
  readonly error: (line: string) => void
  /** The profile that a project here uses, and all of this computer's. */
  readonly profiles: (projectRoot: string) => ProjectProfiles
  /** The copy of an earlier run, which this run sends as it is. */
  readonly continued: SealedExport | undefined
  readonly location?: ReturnType<typeof cloneLocation>
  readonly privateFiles: boolean
  readonly extraProfile: string | undefined
}

/** One export for each machine and project, so that the next run finds it. */
export function exportDirectory({ userDataRoot }: StartupDirectories, runtimeId: string, source: string): string {
  const uploads = join(userDataRoot, "uploads")
  removeExpired(uploads)
  return join(uploads, createHash("sha256").update(`${runtimeId}\0${source}`).digest("hex").slice(0, 16))
}

type CloneAccount = Pick<MachineAccount, "home"> & Partial<Pick<MachineAccount, "exists">>

/** Pin the selected project and resolve the destination before looking for an unfinished upload. */
export function cloneLocation(project: KnownProject, home: string, { accountHome, userDataRoot }: AccountDirectories) {
  const root = cloneRoot(project.root)
  const place = root.startsWith(accountHome + sep) ? machinePath(home, relative(accountHome, root)) : machinePath(accountProjectsDir(home), basename(root))
  const target = { home, root: place, project: machinePath(place, relative(root, project.root)) }
  const id = project.id ?? projectOfFolder(userDataRoot, project.root)?.id
  const folder = project.formerFolder ?? fileIdentity(project.root)
  // Deleting an entry can free its name for another project. A rename keeps the entry itself.
  const entry = id === undefined ? project.root : projectEntryDir(userDataRoot, id)
  const identity = fileIdentity(entry)
  function checkSource(): void {
    if (!identity || !folder || fileIdentity(project.root) !== folder || fileIdentity(entry) !== identity || projectOfFolder(userDataRoot, project.root)?.id !== id) {
      throw new Error("The local project changed. Run setup again and choose the project to copy.")
    }
  }
  checkSource()
  const sourceMarker = "clone-" + createHash("sha256").update(JSON.stringify([userDataRoot, id, identity])).digest("hex")
  return { root, target, checkSource, sourceMarker }
}

/** Plan a clone, using the private file list of a supplied copy on a retry. */
export async function clonePlan(project: KnownProject, account: CloneAccount, input: PlanInput): Promise<ClonePlan> {
  const { directories, runCommand, continued } = input
  const { root, target, checkSource } = input.location ?? cloneLocation(project, account.home, directories)
  const { accountHome, userDataRoot } = directories
  const folders = foldersAt(userDataRoot, project.root)
  const { stateDir } = folders
  const { home } = target
  const occupied = continued ? !continued.units.some((unit) => unit.project) : (await account.exists?.([target.root]))?.[0] ?? false
  const reads = !occupied && continued === undefined
  // The tree is read again when it is copied, so its warnings come then.
  const copied = reads ? await cloneTree(root, folders, runCommand, () => {}) : undefined
  const entries = copied === undefined ? [] : entriesOfUnits(copied).flat()
  const ownFolder = projectStateDir(project.root)
  const privateFiles = await environmentFiles(directories, root, target, await privateFilesOf(entries, cloneFolders(root, folders), runCommand))
  const store = resolveEventStoreDbFile(stateDir)
  const { id: byDefault, availableProfiles, retirements } = input.profiles(project.root)
  // A chat keeps the id of a profile that the person has deleted since then.
  const recorded = [...chatProfiles(stateDir)]
  const sent = availableProfiles
    .filter(({ id }) => id === byDefault || id === input.extraProfile || recorded.some((used) => (retirements[used] ?? used) === id))
    .map(({ id, displayName }) => ({ id, displayName, retired: recorded.filter((used) => retirements[used] === id) }))
  return {
    project, folders, root, target, occupied, checkSource,
    privatePaths: continued?.privateFiles.paths ?? privateFiles.map(({ source }) => source),
    // A store that the repository brings is among the copied files.
    sessionsWait: copied !== undefined && stateDir !== ownFolder && holdsStore(ownFolder) && !copied.tree.some(({ source }) => source === resolveEventStoreDbFile(ownFolder)),
    dataApart: copied?.dataApart ?? continued?.units.some(({ data }) => data !== undefined) ?? false,
    sendsPrivate: input.privateFiles,
    profiles: [...sent.filter(({ id }) => id !== byDefault), ...sent.filter(({ id }) => id === byDefault)],
    accountItems: [...flywheelFiles({ accountHome, userDataRoot, ...folders }, home, undefined, input.error), ...accountFiles(directories, home)],
    bytes: continued?.parts.reduce((sum, { bytes }) => sum + bytes, 0) ?? entries.reduce((sum, { size }) => sum + size, 0)
      + (reads && existsSync(store) ? statSync(store).size : 0)
      // The tree has counted the private files of the project itself.
      + (input.privateFiles ? privateFiles.reduce((sum, { path, bytes }) => sum + (path === undefined ? bytes : 0), 0) : 0),
  }
}

/** All that the clone sends and does, as the person reads it before Start.
 *  Old chats can hold a hundred private test files, so the project's own
 *  private files come after them, next to the question. */
export function planLines(plan: ClonePlan, machine: string, resumedFrom: number | undefined): readonly string[] {
  const { project, folders: { stateDir, settingsDir }, target, profiles, privatePaths } = plan
  const ownFolder = projectStateDir(project.root)
  const inState = (path: string): boolean => [stateDir, ownFolder].some((folder) => path.startsWith(folder + sep))
  const withheld = plan.sendsPrivate ? "" : " that stay here, because --copy-env is not given"
  const listed = (title: string, paths: readonly string[]): readonly string[] => paths.length === 0 ? [] : [`  ${title}${withheld}:`, ...paths.map((path) => `    ${path}`)]
  return [
    `Sends to ${machine}${plan.occupied ? "" : `, about ${formatStorageBytes(plan.bytes)} before compression`}:`,
    ...(plan.occupied
      ? [`  ${project.label}: not sent. ${target.root} exists on the machine and stays as it is.`]
      : [`  ${project.label}, to ${target.project}: project files with .git and ignored files, all sessions, their files, skills and memory`,
        ...(plan.root === project.root ? [] : [`  The whole repository goes, not only this folder: ${plan.root}, to ${target.root}`]),
        ...(plan.sessionsWait ? [`  Not sent: the sessions of another Flywheel in ${ownFolder}. To send them too, open the project here first, so that they join it.`] : [])]),
    `  Profiles: ${profiles.length === 0 ? "none" : profiles.map(({ displayName }, index) => index === profiles.length - 1 && profiles.length > 1 ? `${displayName} (default)` : displayName).join(", ")}`,
    "  Account: Flywheel settings, tool servers, skills, memory, instructions, git name and email, ~/.aws/config",
    ...(settingsDir === undefined ? [] : [`  Not sent, because they can hold keys: the settings of ${project.label} in ${projectSettingsFile(settingsDir)}`]),
    ...listed("Private files of sessions", privatePaths.filter(inState)),
    ...listed("Private files", privatePaths.filter((path) => !inState(path))),
    ...(plan.occupied ? [] : ["  Then runs the project's setup with mise and direnv."]),
    ...(resumedFrom === undefined ? [] : [`Continues with the copy of ${new Date(resumedFrom).toLocaleString()}.`]),
  ]
}

/** Makes the whole copy in `directory`. The store and the tree are snapshots
 *  of this moment. A private file that the plan did not show stays out, and
 *  the export names it. The store's copy is then made ready for its new place:
 *  folders move and running work rests, and this computer's store is never
 *  touched. A copy that fails leaves nothing. */
export async function buildClone(plan: ClonePlan, directory: string, { directories, runCommand, error }: Pick<PlanInput, "directories" | "runCommand" | "error">): Promise<SealedExport> {
  const startedAt = Date.now()
  const { project, folders, root, target } = plan
  const { stateDir } = folders
  const sent = cloneFolders(root, folders)
  const [{ path: state }] = sent
  try {
    plan.checkSource()
    startExport(directory)
    const units: TransferUnit[] = []
    const outside: SetupItem[] = []
    const late: string[] = []
    // No unit holds the data of a project that is not sent, or of which Flywheel keeps nothing.
    let dataUnit = -1
    if (!plan.occupied) {
      const store = resolveEventStoreDbFile(stateDir)
      const snapshot = join(directory, "store.sqlite")
      // The store comes first, so every file that a chat names is copied too.
      if (hasStoreToSend(stateDir)) await withStoreHeld(stateDir, () => snapshotEventStore(store, snapshot))
      const copy = await cloneTree(root, folders, runCommand, error)
      const copied = entriesOfUnits(copy)
      const entries = copied.flat()
      if (copy.data.length > 0) dataUnit = copied.length - 1
      const privateFiles = await environmentFiles(directories, root, target, await privateFilesOf(entries, sent, runCommand))
      const held = new Set(privateFiles.map(({ source }) => source))
      plan.checkSource()
      for (const [index, unit] of copied.entries()) {
        units.push(index === 0
          ? { to: target.root, section: "Project files", project: { root: target.project, label: project.label } }
          : { to: machinePath(target.root, state), section: "Session files", data: { project: target.project, path: state } })
        await stageTree(unit.filter(({ source }) => !held.has(source)), stagedUnit(directory, index), runCommand, error)
      }
      for (const file of privateFiles) {
        if (!plan.privatePaths.includes(file.source)) late.push(file.source)
        else if (plan.sendsPrivate && file.path === undefined) outside.push(file)
        else if (plan.sendsPrivate && file.path !== undefined) stagePrivate(file, file.path, stagedUnit(directory, copied.findIndex((unit) => unit.some(({ source }) => source === file.source))))
      }
      if (plan.sourceMarker) {
        const staged = stagedUnit(directory, 0)
        const folder = join(staged, state)
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        if (realpathSync(folder) !== join(realpathSync(staged), state)) throw new Error("The clone marker would leave the copied project.")
        writeFileSync(join(folder, plan.sourceMarker), "", { flag: "wx", mode: 0o600 })
      }
      if (dataUnit !== -1) {
        const inProject = relative(root, project.root)
        const stagedState = projectStateDir(join(stagedUnit(directory, dataUnit), inProject))
        // A private account folder: nothing here may reach this account.
        const accountHome = join(directory, "account")
        mkdirSync(accountHome, { mode: 0o700 })
        const account = { accountHome, userDataRoot: join(accountHome, FLYWHEEL_DIR_NAME) }
        // A machine looks for the data of a project where its store is, so a project without one gets an empty one.
        renameSync(existsSync(snapshot) ? snapshot : emptyStore(account, directory), resolveEventStoreDbFile(stagedState))
        const copiedFolders = new Set(["", ...entries.flatMap(({ path, kind }) => kind === "directory" ? [path] : [])])
        await settleClonedProjectState({ ...account, projectRoot: join(stagedUnit(directory, 0), inProject), stateDir: stagedState }, (folder) => {
          const path = placeAmong(sent, folder)?.path
          return path !== undefined && copiedFolders.has(path) ? machinePath(target.root, path) : undefined
        })
      }
    }
    const storePath = `${state}/${EVENT_STORE_MEMBER}`
    stageItems(outside, "Private files", directory, units)
    stageItems(plan.accountItems, "Account files", directory, units)
    plan.checkSource()
    const sealed = sealExport(directory, units, {
      privateFiles: { sent: plan.sendsPrivate, paths: plan.privatePaths, late },
      omits: (unit, path) => unit === dataUnit && path.startsWith(`${state}/`) && path !== storePath && isLocalState(path.slice(state.length + 1)),
      sectionOf: (unit, path) => unit !== dataUnit ? undefined : path === storePath ? "Sessions" : path === state ? "Session files" : undefined,
    })
    log.info("a copy for a machine was made", { units: units.length, parts: sealed.parts.length, occupied: plan.occupied, durationMs: Date.now() - startedAt })
    return sealed
  } catch (cause) {
    removeExport(directory)
    log.warn("a copy for a machine could not be made", { errorKind: cause instanceof Error ? cause.name : typeof cause, durationMs: Date.now() - startedAt })
    throw cause
  }
}

/** Makes a store without sessions in a folder of its own below `directory`, and answers its file. */
function emptyStore(account: AccountDirectories, directory: string): string {
  const stateDir = projectStateDir(join(directory, "empty"))
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const { dbFile, generation } = prepareWorkspaceState({ ...account, projectRoot: directory, stateDir }, undefined, { isCopy: true })
  generation.release()
  return dbFile
}

/** An export of single files and folders, with no project. */
export function buildItems(items: readonly SetupItem[], directory: string): SealedExport {
  try {
    startExport(directory)
    const units: TransferUnit[] = []
    stageItems(items, "Files", directory, units)
    return sealExport(directory, units)
  } catch (cause) {
    removeExport(directory)
    throw cause
  }
}

function stageItems(items: readonly SetupItem[], section: string, directory: string, units: TransferUnit[]): void {
  for (const item of items) {
    item.stage(stagedUnit(directory, units.length))
    units.push({ to: item.to, section })
  }
}

/** Puts a private file at `path` of the staged tree, which left its place
 *  free. The tree keeps the project's links, so a write through one would
 *  land outside the copy. */
function stagePrivate(file: SetupItem, path: string, staged: string): void {
  const folder = dirname(join(staged, path))
  if (realpathSync(folder) !== join(realpathSync(staged), dirname(path))) throw new Error(`The copy of ${path} would leave the copied project.`)
  file.stage(join(staged, path))
}
