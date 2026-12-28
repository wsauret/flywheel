import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"

import { sessionHistoryMigrations } from "./migrations/session-history.js"
import { installedWorkspaceMigrations } from "../module-contract/module-catalog.js"
import { durationMs } from "../../infra/diagnostics/operation-log.js"
import { Log } from "../../infra/diagnostics/log.js"
import { MOVE_NOTE } from "../../infra/projects/project-place.js"
import { projectOfFolder } from "../../infra/projects/project-records.js"
import { followProjectFolders } from "./fact-folders.js"
import type { ProjectDirectories, ProjectFolders } from "../../infra/platform/files/directory-authorities.js"
import { openExistingStateDirectory, openStateDirectory, projectStateDir } from "../../infra/platform/files/project-state-directory.js"
import { acquireProjectStateGeneration, type SharedProjectStateLease } from "./project-state-lease.js"
import { resolveEventStoreDbFile } from "../../infra/platform/files/paths.js"
import type { LocalSqliteEventStore } from "../../infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../infra/substrate/store/sqlite-event-store.js"
import { requireCurrentGeneration, settleWorkspaceGeneration } from "./workspace-state-generation.js"
import { deleteRetiredFormatChats, RETIRED_FORMAT_PASS_ID } from "./migrations/retired-format-chats.js"
import { readFactPassSettlement, recordFactPassSettlement } from "./migrations/engine.js"
import { removeUnfinishedRebuild } from "../session/persistence/storage/event-store-rebuild.js"
import { excludeStateFromGit } from "./state-git-exclude.js"
import type { StartupReached } from "../../protocol/runtime/startup-steps.js"

const log = Log.create({ service: "workspace-state" })

/** What one start settled on: the event store it may open, and its ownership of
 *  the generation that store belongs to. */
export interface WorkspaceStatePreparation {
  readonly dbFile: string
  /** Shared ownership of the generation this preparation settled on. The caller
   *  releases it when it closes the store; while it is held, no exclusive
   *  owner may rewrite the generation underneath it. */
  readonly generation: SharedProjectStateLease
}

/** Open this project's state generation, or create one when the project has
 *  none, and upgrade its facts. State of another generation is refused with
 *  its layout kept.
 *
 *  The whole lease is bound to one held `.flywheel` directory. Admission
 *  tightens its permissions only after it recognizes the generation.
 *  The gate and the generation check are therefore operations on one directory,
 *  so a `.flywheel` replaced after the gate was acquired cannot split the lock
 *  from the generation it guards.
 *
 *  The folders that its facts record follow the project's folder to its place
 *  now. With `isCopy`, which names the store of a project on its way to another
 *  computer, the recorded folders stay for `relocateFactFolders`.
 *
 *  Only an open of the project makes its entry (`openProject`). A run inside
 *  another process has none. For a run that named its data folder, no record
 *  counts: the recorded folders of a store that names none are those of the
 *  project root that the run has (PI-AGENT-210). */
export function prepareWorkspaceState(directories: ProjectDirectories, onStartupStep?: (reached: StartupReached) => void, { isCopy = false }: { readonly isCopy?: boolean } = {}): WorkspaceStatePreparation {
  const { projectRoot, stateDir, userDataRoot, namesData } = directories
  const firstRoot = namesData ? undefined : projectOfFolder(userDataRoot, projectRoot)?.address.name
  const flywheel = openStateDirectory(stateDir)
  const generation = acquireProjectStateGeneration(flywheel)
  let downgraded: SharedProjectStateLease | undefined
  try {
    const dbFile = resolveEventStoreDbFile(stateDir)
    const settled = settleWorkspaceGeneration(flywheel, dbFile, generation.otherOwnersLive)
    // A rebuild runs only in this exclusive window, so a copy found in it
    // belongs to a run that was cut, and the store it was made from is whole.
    removeUnfinishedRebuild(flywheel, dbFile)
    if (settled === "current") runMigrations(dbFile, directories, generation.otherOwnersLive, onStartupStep)
    // A live owner writes facts that name the root that it opened, so only a start that owns the store alone moves them.
    if (!isCopy && !generation.otherOwnersLive) {
      const started = performance.now()
      // The address keeps the first path of the project, unless another project had that path before.
      const moved = followProjectFolders(dbFile, directories, firstRoot !== undefined && isAbsolute(firstRoot) ? firstRoot : undefined, () => onStartupStep?.({ step: "stored-facts", pass: { label: "folders of a moved project", step: 1, total: 1 } }))
      if (moved > 0) log.info("the recorded folders of a project follow its folders", { projectRoot, moved, durationMs: durationMs(started) })
    }
    for (const recovery of installedWorkspaceMigrations("startup-recovery", generation.otherOwnersLive)) {
      recovery.run({ dbFile, directories })
    }
    downgraded = generation.downgrade()
    // Only once the workspace is settled: a start that refuses one leaves the
    // tree exactly as it found it, git's own ignores included.
    if (stateDir === projectStateDir(projectRoot)) excludeStateFromGit(projectRoot)
    return { dbFile, generation: downgraded }
  } finally {
    if (!downgraded) generation.release()
  }
}

/** Runs `read` over the project's event store for a command that only reads.
 *  The store is held meanwhile, so no other start replaces it, and its facts
 *  are upgraded first, so `read` decodes them under the current schemas.
 *
 *  Such a command makes no project of a folder: nothing gets an entry, and
 *  where no store is, `read` gets an empty one in memory and nothing is
 *  created. The recorded folders of a moved project stay for the next
 *  `prepareWorkspaceState`. Refuses a store as that does, also one that a cut
 *  move left without its name. */
export async function readWorkspaceState<T>(directories: ProjectDirectories, read: (store: LocalSqliteEventStore) => Promise<T>): Promise<T> {
  const dbFile = resolveEventStoreDbFile(directories.stateDir)
  // A move names the store before it deletes its note, so the look at the note comes first.
  const generation = existsSync(join(directories.stateDir, MOVE_NOTE)) || existsSync(dbFile) ? holdUpgradedStore(directories, dbFile) : undefined
  try {
    const store = createSqliteEventStore(generation === undefined ? ":memory:" : dbFile)
    try {
      return await read(store)
    } finally {
      store.close()
    }
  } finally {
    generation?.release()
  }
}

function holdUpgradedStore(directories: ProjectDirectories, dbFile: string): SharedProjectStateLease | undefined {
  const flywheel = openExistingStateDirectory(directories.stateDir)
  if (flywheel === undefined) return undefined
  const generation = acquireProjectStateGeneration(flywheel)
  let downgraded: SharedProjectStateLease | undefined
  try {
    requireCurrentGeneration(flywheel, dbFile, generation.otherOwnersLive)
    runMigrations(dbFile, directories, generation.otherOwnersLive)
    downgraded = generation.downgrade()
    return downgraded
  } finally {
    if (!downgraded) generation.release()
  }
}

/** The event store of the generation the owning start already prepared. An
 *  in-process participant (the background history Worker) uses this: the
 *  process that owns the generation holds it for the whole lifetime of every
 *  reader inside that process, so a participant takes no ownership of its own
 *  and never creates anything. */
export function openWorkspaceState({ projectRoot, stateDir }: ProjectFolders): string {
  const dbFile = resolveEventStoreDbFile(stateDir)
  const flywheel = openExistingStateDirectory(stateDir)
  if (!flywheel) throw new Error(`this project holds no prepared workspace state: ${projectRoot}`)
  try {
    requireCurrentGeneration(flywheel, dbFile, true)
    return dbFile
  } finally {
    flywheel.close()
  }
}

/** Historical facts are upgraded before any reader opens the store. Each
 * migration isolates unreadable historical rows from healthy work.
 *
 * Chats in a retired format go first, before the conversions of living sessions. That
 * pass needs the store alone; a start beside a live peer leaves it to the next
 * sole one, which finds its name missing from the settled row.
 *
 * Every pass is incremental, so an open where nothing was appended since the
 * last complete run has no work: one read of the settled row decides that, and
 * the passes do not each open the store to find it out. The head is read
 * before the first pass, so a fact another owner appends while the passes run
 * lies above the recorded `through` and the next open looks again. */
function runMigrations(dbFile: string, directories: ProjectDirectories, otherOwnersLive: boolean, onStartupStep?: (reached: StartupReached) => void): void {
  const passes = [...sessionHistoryMigrations, ...installedWorkspaceMigrations("stored-facts", otherOwnersLive)]
  const labels = passes.map(({ label }) => label)
  if (!otherOwnersLive) labels.unshift(RETIRED_FORMAT_PASS_ID)
  const settlement = readFactPassSettlement(dbFile, labels)
  if (settlement.settled) return
  let through = settlement.head
  let step = 0
  const report = (label: string) => onStartupStep?.({ step: "stored-facts", pass: { label, step: ++step, total: labels.length } })
  let complete = true
  if (!otherOwnersLive) {
    report("sessions in a retired format")
    complete = deleteRetiredFormatChats(dbFile, directories.stateDir)
    // No peer can append here, so include our own deletion marks in the settlement.
    through = readFactPassSettlement(dbFile, labels).head
  }
  for (const pass of passes) {
    report(pass.label)
    pass.run({ dbFile, directories })
  }
  if (complete) recordFactPassSettlement(dbFile, labels, through)
}