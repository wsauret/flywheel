import { sessionHistoryMigrations } from "./migrations/session-history.js"
import { installedWorkspaceMigrations } from "../module-contract/module-catalog.js"
import * as fs from "node:fs"
import { openContainedDirectory, openExistingContainedDirectory } from "../../infra/platform/files/descriptor-directory.js"
import { FLYWHEEL_DIR_NAME, type ProjectDirectories } from "../../infra/platform/files/directory-authorities.js"
import { acquireProjectStateGeneration, type SharedProjectStateLease } from "./project-state-lease.js"
import { resolveEventStoreDbFile } from "../../infra/platform/files/paths.js"
import { requireCurrentGeneration, settleWorkspaceGeneration } from "./workspace-state-generation.js"
import { deleteRetiredFormatChats, RETIRED_FORMAT_PASS_ID } from "./migrations/retired-format-chats.js"
import { readFactPassSettlement, recordFactPassSettlement } from "./migrations/engine.js"
import { removeUnfinishedRebuild } from "../session/persistence/storage/event-store-rebuild.js"
import { excludeStateFromGit } from "./state-git-exclude.js"
import type { StartupReached } from "../../protocol/runtime/startup-steps.js"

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
 *  from the generation it guards. */
export function prepareWorkspaceState(directories: ProjectDirectories, onStartupStep?: (reached: StartupReached) => void): WorkspaceStatePreparation {
  const projectRoot = directories.projectRoot
  // Every contained operation below is rooted at this base, so the base must
  // exist before one can open it. A workspace opened for the first time need
  // not: the base is the user's own directory and keeps the user's own mode,
  // while everything Flywheel owns below it is private.
  fs.mkdirSync(projectRoot, { recursive: true })
  const flywheel = openContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])
  const generation = acquireProjectStateGeneration(flywheel)
  let downgraded: SharedProjectStateLease | undefined
  try {
    const dbFile = resolveEventStoreDbFile(projectRoot)
    const settled = settleWorkspaceGeneration(flywheel, dbFile, generation.otherOwnersLive)
    // A rebuild runs only in this exclusive window, so a copy found in it
    // belongs to a run that was cut, and the store it was made from is whole.
    removeUnfinishedRebuild(flywheel, dbFile)
    if (settled === "current") runMigrations(dbFile, directories, generation.otherOwnersLive, onStartupStep)
    for (const recovery of installedWorkspaceMigrations("startup-recovery", generation.otherOwnersLive)) {
      recovery.run({ dbFile, directories })
    }
    downgraded = generation.downgrade()
    // Only once the workspace is settled: a start that refuses one leaves the
    // tree exactly as it found it, git's own ignores included.
    excludeStateFromGit(projectRoot)
    return { dbFile, generation: downgraded }
  } finally {
    if (!downgraded) generation.release()
  }
}

/** The event store of the generation the owning start already prepared. An
 *  in-process participant (the background history Worker) uses this: the
 *  process that owns the generation holds it for the whole lifetime of every
 *  reader inside that process, so a participant takes no ownership of its own
 *  and never creates anything. */
export function openWorkspaceState(projectRoot: string): string {
  const dbFile = resolveEventStoreDbFile(projectRoot)
  const flywheel = openExistingContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])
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
    complete = deleteRetiredFormatChats(dbFile, directories.projectRoot)
    // No peer can append here, so include our own deletion marks in the settlement.
    through = readFactPassSettlement(dbFile, labels).head
  }
  for (const pass of passes) {
    report(pass.label)
    pass.run({ dbFile, directories })
  }
  if (complete) recordFactPassSettlement(dbFile, labels, through)
}