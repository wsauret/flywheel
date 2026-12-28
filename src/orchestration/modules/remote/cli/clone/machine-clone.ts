import { createHash } from "node:crypto"
import { existsSync, mkdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, sep } from "node:path"

import { Log } from "../../../../../infra/diagnostics/log.js"
import type { OwnedCommandRunner } from "../../../../../infra/owned-command.js"
import { FLYWHEEL_DIR_NAME, type StartupDirectories } from "../../../../../infra/platform/files/directory-authorities.js"
import { accountProjectsDir, resolveEventStoreDbFile } from "../../../../../infra/platform/files/paths.js"
import { snapshotEventStore } from "../../../../../infra/substrate/store/event-store-snapshot.js"
import { formatStorageBytes } from "../../../../../protocol/store-reclaim.js"
import type { AuthProfileResolution } from "../../../../auth/auth-profile-manager.js"
import type { KnownProject } from "../../../../app-service/account/known-projects.js"
import { settleClonedProjectState } from "../../../../app-service/project-state/worker/cloned-project-state.js"
import { withStoreHeld } from "../../../../workspace-state/project-state-lease.js"
import { chatProfiles, cloneRoot, cloneTree, isLocalState, privateFilesOf, stageTree } from "./clone-source.js"
import type { MachineAccount, SentAccountProfile } from "../account/machine-account.js"
import { removeExpired, removeExport, sealExport, stagedUnit, startExport, type SealedExport, type TransferUnit } from "./machine-export.js"
import { accountFiles, environmentFiles, flywheelFiles, machinePath, type SetupItem } from "../machine-files.js"

const log = Log.create({ service: "machine-clone" })
const EVENT_STORE = "flywheel.sqlite"

/** A clone of one local project and the account around it (PI-REMOTE-047),
 *  as the person approves it before anything leaves this computer. */
export interface ClonePlan {
  readonly project: KnownProject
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
  readonly privateFiles: boolean
  readonly extraProfile: string | undefined
}

/** One export for each machine and project, so that the next run finds it. */
export function exportDirectory({ userDataRoot }: StartupDirectories, runtimeId: string, source: string): string {
  const uploads = join(userDataRoot, "uploads")
  removeExpired(uploads)
  return join(uploads, createHash("sha256").update(`${runtimeId}\0${source}`).digest("hex").slice(0, 16))
}

export async function clonePlan(project: KnownProject, account: Pick<MachineAccount, "home"> & Partial<Pick<MachineAccount, "exists">>, input: PlanInput): Promise<ClonePlan> {
  const { directories, runCommand } = input
  const { accountHome } = directories
  const root = cloneRoot(project.root)
  const { home } = account
  const place = root.startsWith(accountHome + sep) ? machinePath(home, relative(accountHome, root)) : machinePath(accountProjectsDir(home), basename(root))
  const target = { home, root: place, project: machinePath(place, relative(root, project.root)) }
  const { continued } = input
  const occupied = continued ? !continued.units.some((unit) => unit.project) : (await account.exists?.([place]))?.[0] ?? false
  const reads = !occupied && continued === undefined
  // The tree is read again when it is copied, so its warnings come then.
  const entries = !reads ? [] : await cloneTree(root, project.root, runCommand, () => {})
  const privateFiles = await environmentFiles(directories, root, target, await privateFilesOf(entries, root, runCommand))
  const store = resolveEventStoreDbFile(project.root)
  const { id: byDefault, availableProfiles, retirements } = input.profiles(project.root)
  // A chat keeps the id of a profile that the person has deleted since then.
  const recorded = [...chatProfiles(project.root)]
  const sent = availableProfiles
    .filter(({ id }) => id === byDefault || id === input.extraProfile || recorded.some((used) => (retirements[used] ?? used) === id))
    .map(({ id, displayName }) => ({ id, displayName, retired: recorded.filter((used) => retirements[used] === id) }))
  return {
    project, root, target, occupied,
    privatePaths: continued?.privateFiles.paths ?? privateFiles.map(({ source }) => source),
    sendsPrivate: input.privateFiles,
    profiles: [...sent.filter(({ id }) => id !== byDefault), ...sent.filter(({ id }) => id === byDefault)],
    accountItems: [...flywheelFiles({ ...directories, projectRoot: project.root }, home, undefined, input.error), ...accountFiles(directories, home)],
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
  const { project, target, profiles, privatePaths } = plan
  const inState = (path: string): boolean => path.startsWith(join(project.root, FLYWHEEL_DIR_NAME) + sep)
  const withheld = plan.sendsPrivate ? "" : " that stay here, because --copy-env is not given"
  const listed = (title: string, paths: readonly string[]): readonly string[] => paths.length === 0 ? [] : [`  ${title}${withheld}:`, ...paths.map((path) => `    ${path}`)]
  return [
    `Sends to ${machine}${plan.occupied ? "" : `, about ${formatStorageBytes(plan.bytes)} before compression`}:`,
    ...(plan.occupied
      ? [`  ${project.label}: not sent. ${target.root} exists on the machine and stays as it is.`]
      : [`  ${project.label}, to ${target.project}: project files with .git and ignored files, all sessions, their files, skills and memory`,
        ...(plan.root === project.root ? [] : [`  The whole repository goes, not only this folder: ${plan.root}, to ${target.root}`])]),
    `  Profiles: ${profiles.length === 0 ? "none" : profiles.map(({ displayName }, index) => index === profiles.length - 1 && profiles.length > 1 ? `${displayName} (default)` : displayName).join(", ")}`,
    "  Account: Flywheel settings, tool servers, skills, memory, instructions, git name and email, ~/.aws/config",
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
  const { project, root, target } = plan
  try {
    startExport(directory)
    const units: TransferUnit[] = []
    const state = relative(root, join(project.root, FLYWHEEL_DIR_NAME)).split(sep).join("/")
    const outside: SetupItem[] = []
    const late: string[] = []
    if (!plan.occupied) {
      const staged = stagedUnit(directory, 0)
      units.push({ to: target.root, section: "Project files", project: { root: target.project, label: project.label } })
      const store = resolveEventStoreDbFile(project.root)
      const snapshot = join(directory, "store.sqlite")
      // The store comes first, so every file that a chat names is copied too.
      if (existsSync(store)) await withStoreHeld(project.root, () => snapshotEventStore(store, snapshot))
      const entries = await cloneTree(root, project.root, runCommand, error)
      const privateFiles = await environmentFiles(directories, root, target, await privateFilesOf(entries, root, runCommand))
      const held = new Set(privateFiles.map(({ path }) => path))
      await stageTree(entries.filter(({ path }) => !held.has(path)), staged, runCommand, error)
      for (const file of privateFiles) {
        if (!plan.privatePaths.includes(file.source)) late.push(file.source)
        else if (plan.sendsPrivate && file.path === undefined) outside.push(file)
        else if (plan.sendsPrivate && file.path !== undefined) stagePrivate(file, file.path, staged)
      }
      if (plan.sourceMarker) {
        const folder = join(staged, state)
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        if (realpathSync(folder) !== join(realpathSync(staged), state)) throw new Error("The clone marker would leave the copied project.")
        writeFileSync(join(folder, plan.sourceMarker), "", { flag: "wx", mode: 0o600 })
      }
      if (existsSync(snapshot)) {
        const stagedProject = join(staged, relative(root, project.root))
        mkdirSync(join(stagedProject, FLYWHEEL_DIR_NAME), { recursive: true, mode: 0o700 })
        renameSync(snapshot, resolveEventStoreDbFile(stagedProject))
        // A private account folder: nothing here may reach this account.
        const accountHome = join(directory, "account")
        mkdirSync(accountHome, { mode: 0o700 })
        await settleClonedProjectState({ accountHome, userDataRoot: join(accountHome, FLYWHEEL_DIR_NAME), projectRoot: stagedProject }, (folder) => {
          if (folder !== root && !folder.startsWith(root + sep)) return undefined
          const path = relative(root, folder)
          return existsSync(join(staged, path)) ? machinePath(target.root, path) : undefined
        })
      }
    }
    stageItems(outside, "Private files", directory, units)
    stageItems(plan.accountItems, "Account files", directory, units)
    const sealed = sealExport(directory, units, {
      privateFiles: { sent: plan.sendsPrivate, paths: plan.privatePaths, late },
      omits: (unit, path) => unit === 0 && !plan.occupied && path.startsWith(`${state}/`) && path !== `${state}/${EVENT_STORE}` && isLocalState(path.slice(state.length + 1)),
      sectionOf: (unit, path) => unit !== 0 || plan.occupied ? undefined : path === `${state}/${EVENT_STORE}` ? "Sessions" : path === state ? "Session files" : undefined,
    })
    log.info("a copy for a machine was made", { units: units.length, parts: sealed.parts.length, occupied: plan.occupied, durationMs: Date.now() - startedAt })
    return sealed
  } catch (cause) {
    removeExport(directory)
    log.warn("a copy for a machine could not be made", { errorKind: cause instanceof Error ? cause.name : typeof cause, durationMs: Date.now() - startedAt })
    throw cause
  }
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
