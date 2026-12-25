import { openExistingContainedDirectory } from "../../infra/platform/files/descriptor-directory.js"
import { FLYWHEEL_DIR_NAME } from "../../infra/platform/files/directory-authorities.js"
import { resolveEventStoreDbFile } from "../../infra/platform/files/paths.js"
import { isSqliteBusyError } from "../../infra/platform/files/sqlite-durability.js"
import { buildRequestIndex } from "../../infra/substrate/store/sqlite-event-store-core.js"
import type { StorageReclaimOutcome } from "../../protocol/store-reclaim.js"
import type { RewrittenFacts } from "./migrations/engine.js"
import { sharedPromptTextWriter, sharePromptText } from "./migrations/shared-prompt-text.js"
import { acquireProjectStateGeneration } from "./project-state-lease.js"
import { eraseDeletedSessions, eraseDeletedSessionsStep } from "../session/persistence/storage/deleted-session-erase.js"
import { dropOldSearchTables, pruneRetiredFactFamilies, pruneSupersededFacts, readStoreUsage, type StoreUsage } from "../session/persistence/storage/event-store-maintenance.js"
import { OLD_STORE_STAYS, rebuildEventStore, STORE_WAS_REBUILT, storeHeldElsewhere, storeRebuildRefusal, storeRebuildSpace, storeStep, storeStepFailure, type StoreRebuild } from "../session/persistence/storage/event-store-rebuild.js"

/** How long one erase step runs on a store that nothing else uses. It bounds
 *  one transaction, and so the size of the WAL, not anybody's wait. */
const EXCLUSIVE_ERASE_STEP_MS = 1_000

/** One run's outcome, which the clients show, and what only the service's
 *  record of the run states: the facts whose prompt text moved to the shared
 *  text store, and what the rebuild did. */
export interface StoreReclaimResult {
  readonly outcome: StorageReclaimOutcome
  readonly sharedPrompts?: RewrittenFacts
  readonly rebuild?: StoreRebuild
}

const NO_STORE: StoreReclaimResult = { outcome: { kind: "refused", reason: "no-store", message: "This project holds no Flywheel store." } }
const BUSY: StoreReclaimResult = { outcome: { kind: "refused", reason: "busy", message: "Another Flywheel process has this project open. Close it, then run Reclaim storage again. Nothing was changed." } }
/** A program that takes no lease, such as a database browser, holds the store: closing Flywheel sessions would not release it. */
const HELD: StoreReclaimResult = { outcome: { kind: "refused", reason: "busy", message: "Another program has this project's store open. Close that program, then run Reclaim storage again. Nothing was changed." } }

/** Runs the whole reclaim on a store no runtime has open: takes the project's
 *  state generation exclusively, checks the space, erases the deleted chats,
 *  deletes the retired and the superseded rows, the content that nothing
 *  names, and the old search tables, moves inline prompt text to the shared
 *  text store, and rebuilds the file, which also moves it to incremental
 *  auto-vacuum. It then builds the request-id index the store lacks, after the rebuild, whose
 *  free space does not count the index. Every refusal comes before the first
 *  change: a process that holds the generation, such as a headless run, a
 *  disk without room, or a program that holds the store without a lease. A
 *  step that fails throws a `storeStepFailure`, whose message is for the
 *  person. Synchronous and minutes long on a large store, so only a Worker
 *  calls it. */
export async function reclaimStoreExclusively(projectRoot: string, options: { readonly busyTimeoutMs?: number } = {}): Promise<StoreReclaimResult> {
  const flywheel = openExistingContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])
  if (!flywheel) return NO_STORE
  const generation = storeStep("Closing the project to other processes", OLD_STORE_STAYS, () => acquireProjectStateGeneration(flywheel))
  try {
    if (generation.otherOwnersLive) return BUSY
    const dbPath = resolveEventStoreDbFile(projectRoot)
    let usage: StoreUsage | undefined
    try {
      // Only the sizes are read here; the run itself deletes every superseded row.
      usage = readStoreUsage(dbPath, 0, options)
      if (!usage) return NO_STORE
      const refusal = storeRebuildRefusal(storeRebuildSpace(dbPath, usage), "Reclaim storage")
      if (refusal !== undefined) return { outcome: { kind: "refused", reason: "disk-space", message: refusal } }
      if (storeHeldElsewhere(dbPath, options.busyTimeoutMs)) return HELD
    } catch (error) {
      // An exclusive lock of another program refuses the first read already.
      if (isSqliteBusyError(error)) return HELD
      throw storeStepFailure("Reading the store", error, OLD_STORE_STAYS)
    }
    const rowsDeleted = await deleteUnusedRows(projectRoot, dbPath).catch((error: unknown) => { throw storeStepFailure("Deleting unused rows", error, OLD_STORE_STAYS) })
    const sharedPrompts = await sharePromptText(dbPath, sharedPromptTextWriter(dbPath), {}).catch((error: unknown) => { throw storeStepFailure("Moving prompt text to the shared store", error, OLD_STORE_STAYS) })
    const rebuild = rebuildEventStore(flywheel, dbPath)
    storeStep("Building the request-id index", STORE_WAS_REBUILT, () => { buildRequestIndex(dbPath) })
    const afterBytes = storeStep("Reading the new size", STORE_WAS_REBUILT, () => readStoreUsage(dbPath, 0)?.storeBytes ?? 0)
    return { outcome: { kind: "reclaimed", beforeBytes: usage.storeBytes, afterBytes, rowsDeleted }, sharedPrompts, rebuild }
  } finally {
    generation.release()
  }
}

/** Deletes in place everything that the rebuild need not copy, and answers how
 *  many rows went. The unnamed content and the old search tables are no rows
 *  of the store's history, so they do not count. */
async function deleteUnusedRows(projectRoot: string, dbPath: string): Promise<number> {
  const erased = await eraseDeletedSessions(projectRoot, (sessionIds) => eraseDeletedSessionsStep(dbPath, sessionIds, EXCLUSIVE_ERASE_STEP_MS))
  const retired = pruneRetiredFactFamilies(dbPath)
  const superseded = pruneSupersededFacts(dbPath)
  dropOldSearchTables(dbPath)
  return erased.rowsErased + retired.rowsDeleted + superseded.rowsDeleted
}
