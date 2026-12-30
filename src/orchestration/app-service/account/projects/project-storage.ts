import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import type { ProjectId } from "../../../../infra/projects/project-records.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { StoreUsage } from "../../../session/persistence/storage/event-store-maintenance.js"
import type { AccountService } from "../account-service.js"
import type { MaintenanceQueue } from "../../background/runtime-maintenance-owner.js"
import { readStoreUsage } from "../../../session/persistence/storage/event-store-maintenance.js"
import { storeRebuildSpace, type StoreRebuildSpace } from "../../../session/persistence/storage/event-store-rebuild.js"
import type { StoreReclaimResult } from "../../../workspace-state/store-reclaim.js"
import { formatStorageBytes, type StorageReclaimOutcome, type StorageReclaimPreview } from "../../../../protocol/store-reclaim.js"

const log = Log.create({ service: "storage-reclaim" })

/** The least live data that keeps the service from converting a store to
 *  incremental auto-vacuum by itself (ARCH-RUNTIME-091). A conversion is a
 *  rebuild with the project closed, and its time follows the data it copies:
 *  4.6 to 9.3 s per GB in four runs on a Mac, and 35.6 s per GB in a fifth. A store with this much or more converts only when the
 *  person runs Reclaim storage. */
export const AUTOMATIC_CONVERSION_MAX_LIVE_BYTES = 8 * 1024 ** 3

/** Who started a Reclaim storage run: the person's command, or the service's
 *  automatic conversion of a store from an older release. */
type ReclaimTrigger = "command" | "automatic"

/** The last Reclaim storage run of a project, which the account keeps across
 *  the close and reopen the run causes. */
export interface StoreReclaimRecord {
  readonly outcome: StorageReclaimOutcome
  readonly at: number
}

/** The account's half of the command: closes the project, runs the reclaim,
 *  and opens the project again. Absent in a composition no account serves. */
export interface StorageReclaimHost {
  /** Starts a run, or answers "running" while the project's run has not
   *  reopened it yet. An automatic run raises no notification. */
  start(trigger: ReclaimTrigger): "started" | "running"
  /** True the first time this open asks, so the automatic conversion is
   *  tried at most once per open; always false in the open that an automatic
   *  run's own reopen made, so a run that was refused or failed after the
   *  close never closes the project again and again. */
  claimAutomaticTry(): boolean
  last(): StoreReclaimRecord | undefined
  /** The last run once, for the reopened project to announce; undefined
   *  after that, and when no run ended since. */
  takeAnnouncement(): StoreReclaimRecord | undefined
}

/** One project's store usage and its Reclaim storage command, as the
 *  project's control composition owns them (ARCH-RUNTIME-083). The usage is
 *  live state: each maintenance job reports it when its work is done, and
 *  readers are told each new value; nothing reads the store per render. */
export interface ProjectStorage {
  usage(): StoreUsage | undefined
  onUsage(listener: (usage: StoreUsage) => void): () => void
  report(usage: StoreUsage): void
  last(): StoreReclaimRecord | undefined
  takeAnnouncement(): StoreReclaimRecord | undefined
  /** Reads the store's usage and the free space now, for the person's
   *  confirmation. A one-shot read: page headers and one index walk. The
   *  superseded bytes are the last idle plan's, never a plan of its own. */
  preview(): StorageReclaimPreview
  /** Converts a store that an older release created to incremental
   *  auto-vacuum through the command's own run, without a notification: only
   *  once per open, only when the live usage shows a store not in incremental
   *  mode with less than `AUTOMATIC_CONVERSION_MAX_LIVE_BYTES` of live data,
   *  and only when the space check the command refuses on passes. The caller
   *  asks only after an idle reclaim run finished, while the project runs no
   *  work and nobody uses it. Answers whether the run started. */
  convertOlderStore(): boolean
  /** Starts the reclaim when the space check passes; a refusal changes nothing. */
  reclaim(): { readonly kind: "started" } | { readonly kind: "refused"; readonly message: string }
}

/** The account's Reclaim storage runs: one per project at a time, each a
 *  close of the project, the reclaim job in the maintenance queue, and an
 *  open of the project again. It keeps the last run of each project across
 *  the close and reopen the run causes, so the reopened project shows it. */
export function createStorageReclaims(options: {
  readonly projects: () => Pick<AccountService<{ dispose(): Promise<void> }>, "closeFor" | "open">
  readonly maintenance: Pick<MaintenanceQueue, "reclaim">
}) {
  const records = new Map<ProjectId, StoreReclaimRecord>()
  const unannounced = new Set<ProjectId>()
  // A project stays here from the start of its run until the reopen settles, so
  // a second confirm never chains a second close and rebuild.
  const running = new Set<ProjectId>()
  // A project stays here from an automatic run's reopen until that open settles,
  // so the open the run made never tries the conversion again.
  const automaticReopens = new Set<ProjectId>()
  const run = (id: ProjectId, directories: StartupDirectories, trigger: ReclaimTrigger): void => {
    const started = performance.now()
    const projects = options.projects()
    void projects.closeFor(id, "storage reclaim", { step: "storage-reclaim" }, () => options.maintenance.reclaim(directories))
      .catch((error: unknown): StoreReclaimResult => ({ outcome: { kind: "failed", message: errorMessage(error) } }))
      .then(({ outcome, sharedPrompts, rebuild }) => {
        records.set(id, { outcome, at: Date.now() })
        // The person did not ask for an automatic run, and nothing they ran
        // was cut, so only the Storage status row shows it.
        if (trigger === "command") unannounced.add(id)
        else automaticReopens.add(id)
        log.info("storage reclaim done", {
          projectId: id, trigger, outcome: outcome.kind, durationMs: Math.round(performance.now() - started),
          ...(outcome.kind === "reclaimed" ? { beforeBytes: outcome.beforeBytes, afterBytes: outcome.afterBytes, rowsDeleted: outcome.rowsDeleted } : {}),
          ...(sharedPrompts ? { promptRowsShared: sharedPrompts.rows, promptBytesShared: sharedPrompts.bytesRemoved } : {}),
          ...rebuild,
          ...(outcome.kind === "refused" ? { reason: outcome.reason } : {}),
        })
        return projects.open(id, "storage reclaim")
      })
      .catch((error: unknown) => { log.warn("storage reclaim reopen failed", { projectId: id, error: errorMessage(error) }) })
      .finally(() => {
        running.delete(id)
        automaticReopens.delete(id)
      })
  }
  return {
    host: (id: ProjectId, directories: StartupDirectories): StorageReclaimHost => {
      let automaticTry = !automaticReopens.has(id)
      return {
        start(trigger) {
          if (running.has(id)) return "running"
          running.add(id)
          // The close ends the connection the starting call came on. Its
          // answer travels from this call to the socket in the promise jobs of
          // this task, with no I/O between, so a close begun on a later task
          // follows it on the wire. A connection that ends by itself can still
          // lose it, and its client then reads `last`. No call waits on an automatic run, which closes at
          // once, in the task that found the project idle.
          if (trigger === "automatic") run(id, directories, trigger)
          else setImmediate(() => { run(id, directories, trigger) })
          return "started"
        },
        claimAutomaticTry() {
          const claimed = automaticTry
          automaticTry = false
          return claimed
        },
        last: () => records.get(id),
        takeAnnouncement() {
          if (!unannounced.delete(id)) return undefined
          return records.get(id)
        },
      }
    },
  }
}

/** What the preview tells the person before a run when the volume is short,
 *  or undefined when it has room. The preview rows already show the free and
 *  needed sizes, so it names only what to free and where. */
function spaceShortfall({ directory, neededBytes, freeBytes }: StoreRebuildSpace): string | undefined {
  if (freeBytes >= neededBytes) return undefined
  return `Free ${formatStorageBytes(neededBytes - freeBytes)} more on the disk that holds ${directory} to reclaim storage.`
}

const RUNNING = "Reclaim storage already runs for this project."

export function createProjectStorage(dbPath: string, host: StorageReclaimHost | undefined): ProjectStorage {
  let usage: StoreUsage | undefined
  const listeners = new Set<(usage: StoreUsage) => void>()
  const storage: ProjectStorage = {
    usage: () => usage,
    onUsage(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    report(next) {
      usage = next
      for (const listener of listeners) listener(next)
    },
    last: () => host?.last(),
    takeAnnouncement: () => host?.takeAnnouncement(),
    preview() {
      // Planning the superseded rows walks their payloads, a minute on a
      // large store and on the account's own thread, past the preview's
      // deadline; idle reclaim plans them in its Worker after each open.
      const current = readStoreUsage(dbPath, usage?.supersededBytes ?? 0)
      if (!current) return null
      storage.report(current)
      const space = storeRebuildSpace(dbPath, current)
      const refusal = spaceShortfall(space)
      return {
        storeBytes: current.storeBytes,
        reclaimableBytes: current.reclaimableBytes,
        freeBytes: space.freeBytes,
        neededBytes: space.neededBytes,
        ...(refusal === undefined ? {} : { refusal }),
      }
    },
    convertOlderStore() {
      if (!host?.claimAutomaticTry() || usage === undefined || usage.incremental) return false
      if (usage.liveBytes >= AUTOMATIC_CONVERSION_MAX_LIVE_BYTES) {
        log.debug("automatic store conversion skipped", { dbPath, reason: "live-size", storeBytes: usage.storeBytes, liveBytes: usage.liveBytes })
        return false
      }
      // The usage the last job reported is enough here: the run reads the
      // store again and checks the space again before it deletes anything.
      const { neededBytes, freeBytes } = storeRebuildSpace(dbPath, usage)
      if (freeBytes < neededBytes) {
        log.info("automatic store conversion skipped", { dbPath, reason: "disk-space", storeBytes: usage.storeBytes, neededBytes, freeBytes })
        return false
      }
      // The close this starts makes an open that arrives meanwhile wait on
      // the storage-reclaim step, as for the command (PI-INTERACTION-230).
      // That wait is rare: nobody used the project for a while, and it
      // happens once per store.
      return host.start("automatic") === "started"
    },
    reclaim() {
      if (!host) return { kind: "refused", message: "Reclaim storage runs only in the account service." }
      const preview = storage.preview()
      if (!preview) return { kind: "refused", message: "This project holds no Flywheel store." }
      if (preview.refusal !== undefined) return { kind: "refused", message: preview.refusal }
      if (host.start("command") === "running") return { kind: "refused", message: RUNNING }
      return { kind: "started" }
    },
  }
  return storage
}
