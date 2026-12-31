#!/usr/bin/env bun

import { existsSync } from "node:fs"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { HOLD_GRACE_MS } from "../../orchestration/app-service/account/projects/session-holds.js"
import { Log } from "../../infra/diagnostics/log.js"
import { resolveEventStoreDbFile } from "../../infra/platform/files/paths.js"
import { isSqliteBusyError } from "../../infra/platform/files/sqlite-durability.js"
import {
  pruneRetiredFactFamilies,
  pruneSupersededFacts,
  readEventStoreMaintenanceStats,
  readEventStoreSizeStats,
  shouldVacuum,
  type EventStoreMaintenanceStats,
  type RetiredFamilyPruneResult,
  type SupersededFactPruneResult,
} from "../../orchestration/session/persistence/storage/event-store-maintenance.js"
import { storeHeldElsewhere, storeRebuildRefusal, storeRebuildSpace, vacuumEventStore, type VacuumResult } from "../../orchestration/session/persistence/storage/event-store-rebuild.js"
import type { ContainedDirectory } from "../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { CliArgsError, type CliArgsResult, parseArgsResult } from "../../infra/parsing/cli-args.js"
import { buildRequestIndex, type RequestIndexBuild } from "../../infra/substrate/store/sqlite-event-store-core.js"
import type { ProjectFolders } from "../../infra/platform/files/directory-authorities.js"
import { openExistingStateDirectory } from "../../infra/platform/files/project-state-directory.js"
import { acquireProjectStateGeneration, type ProjectStateLease } from "../../orchestration/workspace-state/project-state-lease.js"
import { requireCurrentGeneration } from "../../orchestration/workspace-state/workspace-state-generation.js"

interface MaintainOptions {
  stats: boolean
  dryRun: boolean
  prune: boolean
  pruneSuperseded: boolean
  vacuum: boolean
  buildRequestIndex: boolean
  full: boolean
  force: boolean
  json: boolean
  help: boolean
}

interface MaintenanceOutput {
  [key: string]: unknown
}

interface DryRunReport {
  readonly retiredRows: number
  readonly retiredPayloadBytes: number
  readonly vacuumThresholdWouldBeMet: boolean
}

/** Maintains one project's event store. The caller selects the folders of the project
 *  at its composition boundary; this command never resolves a project
 *  directory, so the log it opens and the SQLite store it maintains are always
 *  the same project. `busyTimeoutMs` bounds each wait for a program that holds
 *  the store without a lease, before a rebuild is refused. */
export async function runMaintain(argv: readonly string[], { projectRoot, stateDir }: ProjectFolders, { busyTimeoutMs }: { readonly busyTimeoutMs?: number } = {}): Promise<void> {
  const parsed = parseArgs([...argv])
  if (!parsed.ok) {
    console.error(parsed.error.message)
    console.error("")
    console.error(usage())
    process.exitCode = 1
    return
  }
  const options = parsed.options
  if (options.help) {
    console.log(usage())
    return
  }
  try {
    const dbPath = resolveEventStoreDbFile(stateDir)
    if (!existsSync(dbPath)) {
      console.error(`No Flywheel SQLite event store found at ${dbPath}`)
      process.exitCode = 1
      return
    }
    const flywheel = openExistingStateDirectory(stateDir)
    if (!flywheel) throw new Error(`this project holds no Flywheel state: ${projectRoot}`)
    const generation = acquireProjectStateGeneration(flywheel)
    let lease: ProjectStateLease = generation
    try {
      const writes = options.prune || options.pruneSuperseded || options.vacuum || options.buildRequestIndex || options.full
      if (writes && generation.otherOwnersLive) {
        refuse(PROJECT_OPEN)
        return
      }
      requireCurrentGeneration(flywheel, dbPath, generation.otherOwnersLive)
      // A reader can share the generation. A write must keep the exclusive
      // gate until it finishes, or a live index could outlast the rows it read.
      if (!writes) lease = generation.downgrade()
      await Log.init({ stateDir })
      const refusal = mayRebuild(options) ? rebuildRefusal(dbPath, options, busyTimeoutMs) : undefined
      if (refusal !== undefined) {
        refuse(refusal)
        return
      }
      maintain(flywheel, dbPath, options, { dbPath })
    } finally {
      lease.release()
    }
  } catch (err) {
    console.error(errorMessage(err))
    process.exitCode = 1
  }
}

const HOLD_MINUTES = HOLD_GRACE_MS / 60_000
const PROJECT_OPEN = `A Flywheel process has this project open. A project stays open while work runs in it, and for ${HOLD_MINUTES} minutes after its last tab closes. To shrink the store now, run Reclaim storage in Flywheel. Otherwise, close the project's tabs, let its work finish, wait ${HOLD_MINUTES} minutes, then run this command again.`
/** A program that takes no lease, such as a database browser, holds the store: `flywheel kill` would not release it. */
const STORE_HELD = "Another program has this project's store open. Close that program, then run this command again. Nothing was changed."

function refuse(message: string): void {
  console.error(message)
  process.exitCode = 1
}

/** Whether these options can end in a rebuild of the store. Pruning always
 *  offers it, so freed pages are reclaimed in the same run instead of needing
 *  a second command. */
function mayRebuild(options: MaintainOptions): boolean {
  return options.vacuum || deletesRows(options)
}

function deletesRows(options: MaintainOptions): boolean {
  return options.full || options.prune || options.pruneSuperseded
}

/** Why a rebuild cannot run now, asked before the first delete, so a refused
 *  command changes nothing. Whether the freed pages reach the vacuum's
 *  threshold is known only after the deletes, so a command that deletes asks
 *  for the space even when the vacuum is then skipped. */
function rebuildRefusal(dbPath: string, options: MaintainOptions, busyTimeoutMs: number | undefined): string | undefined {
  try {
    const size = readEventStoreSizeStats(dbPath, { busyTimeoutMs })
    const skips = !deletesRows(options) && !options.force && !shouldVacuum(size)
    if (skips) return undefined
    const liveBytes = (size.pageCount - size.freelistCount) * size.pageSize
    return storeRebuildRefusal(storeRebuildSpace(dbPath, { liveBytes }), "This command") ?? (storeHeldElsewhere(dbPath, busyTimeoutMs) ? STORE_HELD : undefined)
  } catch (error) {
    // An exclusive lock of another program refuses the first read already.
    if (isSqliteBusyError(error)) return STORE_HELD
    throw error
  }
}

function maintain(flywheel: ContainedDirectory, dbPath: string, options: MaintainOptions, output: MaintenanceOutput): void {
  // These reports read every event row, so no other option waits for them.
  if (options.stats || options.dryRun || options.full) {
    const stats = readEventStoreMaintenanceStats(dbPath)
    if (options.stats || options.full) {
      output.stats = stats
      if (!options.json) console.log(formatStats(stats))
    }
    if (options.dryRun) {
      const dryRun = dryRunReport(stats)
      output.dryRun = dryRun
      if (!options.json) console.log(formatDryRun(dryRun))
    }
  }
  if (options.prune || options.full) {
    const result = pruneRetiredFactFamilies(dbPath)
    output.prune = result
    if (!options.json) console.log(formatPrune(result))
  }
  if (options.pruneSuperseded || options.full) {
    const result = pruneSupersededFacts(dbPath)
    output.pruneSuperseded = result
    if (!options.json) console.log(formatSupersededPrune(result))
  }
  // The vacuum is the CLI's to run and no other caller's: this command is the
  // one entry point that can be invoked with no session open, which a
  // whole-file rebuild requires.
  if (mayRebuild(options)) {
    const result = vacuumEventStore(flywheel, dbPath, { force: options.force })
    output.vacuum = result
    if (!options.json) console.log(formatVacuum(result))
  }
  // After the rebuild, whose free space does not count the index.
  if (options.buildRequestIndex || options.full) {
    const result = buildRequestIndex(dbPath)
    output.buildRequestIndex = result
    if (!options.json) console.log(formatRequestIndex(result))
  }
  if (options.json) console.log(JSON.stringify(output))
}

function parseArgs(args: string[]): CliArgsResult<MaintainOptions> {
  return parseArgsResult(() => parseArgsOrThrow(args))
}

function parseArgsOrThrow(args: string[]): MaintainOptions {
  const options: MaintainOptions = {
    stats: false,
    dryRun: false,
    prune: false,
    pruneSuperseded: false,
    vacuum: false,
    buildRequestIndex: false,
    full: false,
    force: false,
    json: false,
    help: false,
  }

  for (const arg of args) {
    if (!arg) continue
    switch (arg) {
      case "--help":
      case "-h":
        options.help = true
        break
      case "--stats":
        options.stats = true
        break
      case "--dry-run":
        options.dryRun = true
        break
      case "--prune-retired":
        options.prune = true
        break
      case "--prune-superseded":
        options.pruneSuperseded = true
        break
      case "--vacuum":
        options.vacuum = true
        break
      case "--build-request-index":
        options.buildRequestIndex = true
        break
      case "--full":
        options.full = true
        break
      case "--force":
        options.force = true
        break
      case "--json":
        options.json = true
        break
      default:
        throw new CliArgsError(`Unknown option: ${arg}`)
    }
  }

  if (!options.stats && !options.dryRun && !options.prune && !options.pruneSuperseded && !options.vacuum && !options.buildRequestIndex && !options.full) options.stats = true
  // A dry run writes nothing, so no option that writes reaches the command beside it. The report of --full stays.
  if (options.dryRun) return { ...options, stats: options.stats || options.full, prune: false, pruneSuperseded: false, vacuum: false, buildRequestIndex: false, full: false }
  return options
}

function dryRunReport(stats: EventStoreMaintenanceStats): DryRunReport {
  const reclaimableAfterPrune = stats.reclaimableBytes + stats.retiredPayloadBytes
  return {
    retiredRows: stats.retiredRowCount,
    retiredPayloadBytes: stats.retiredPayloadBytes,
    vacuumThresholdWouldBeMet: shouldVacuum({ dbFileSize: stats.dbFileSize, reclaimableBytes: reclaimableAfterPrune }),
  }
}

function formatStats(stats: EventStoreMaintenanceStats): string {
  const lines = [
    `Event store: ${stats.dbPath}`,
    `DB size: ${formatBytes(stats.dbFileSize)}; WAL: ${formatBytes(stats.walFileSize)}`,
    `SQLite pages: ${stats.pageCount} x ${formatBytes(stats.pageSize)}; free ${stats.freelistCount} (${formatBytes(stats.reclaimableBytes)} reclaimable)`,
    `Retired-family rows: ${stats.retiredRowCount} (${formatBytes(stats.retiredPayloadBytes)} payload)`,
    "",
    "Top event types by row count:",
    ...stats.topByRowCount.map((row) => `  ${String(row.count).padStart(8)}  ${row.type} (${formatBytes(row.payloadBytes)})`),
    "",
    "Top event types by payload bytes:",
    ...stats.topByPayloadBytes.map((row) => `  ${formatBytes(row.payloadBytes).padStart(10)}  ${row.type} (${row.count} row(s))`),
  ]
  return lines.join("\n")
}

function formatDryRun(report: DryRunReport): string {
  return [
    "Dry run:",
    `  retired-family rows eligible for deletion: ${report.retiredRows}`,
    `  retired-family payload bytes: ${formatBytes(report.retiredPayloadBytes)}`,
    `  vacuum threshold would be met after prune: ${report.vacuumThresholdWouldBeMet}`,
  ].join("\n")
}

function formatPrune(result: RetiredFamilyPruneResult): string {
  return [
    "Prune retired fact families:",
    ...result.deletedByType.map((family) => `  ${String(family.count).padStart(8)}  ${family.type} (${formatBytes(family.payloadBytes)})`),
    `  total rows deleted: ${result.rowsDeleted} (${formatBytes(result.payloadBytesDeleted)} payload)`,
  ].join("\n")
}

function formatSupersededPrune(result: SupersededFactPruneResult): string {
  return [
    "Prune superseded facts:",
    ...result.deletedByType.map((family) => `  ${String(family.count).padStart(8)}  ${family.type} (${formatBytes(family.payloadBytes)})`),
    `  total rows deleted: ${result.rowsDeleted} (${formatBytes(result.payloadBytesDeleted)} payload)`,
    `  unnamed content deleted: ${result.contentRowsDeleted} row(s) (${formatBytes(result.contentBytesDeleted)})`,
  ].join("\n")
}

/** The sizes close a run that skips the rebuild as they close one that rebuilds:
 *  a skipped rebuild leaves the file as it was, with its free pages inside. */
function formatVacuum(result: VacuumResult): string {
  const beforeBytes = result.before.dbFileSize + result.before.walFileSize
  const afterBytes = result.after ? result.after.dbFileSize + result.after.walFileSize : beforeBytes
  return [
    result.skippedReason ? `Vacuum skipped: ${result.skippedReason}; no rebuild needed` : "Vacuum:",
    `  before: ${formatBytes(beforeBytes)} (${formatBytes(result.before.reclaimableBytes)} reclaimable)`,
    `  after: ${formatBytes(afterBytes)}`,
    `  reclaimed: ${formatBytes(Math.max(0, beforeBytes - afterBytes))}`,
  ].join("\n")
}

function formatRequestIndex(result: RequestIndexBuild): string {
  if (!result.built) return "Request-id index: already present"
  return `Request-id index: built over ${result.rows} fact(s), ${result.indexedRows} with a request id, in ${result.durationMs} ms`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KiB", "MiB", "GiB", "TiB"]
  let value = bytes / 1024
  for (let index = 0; index < units.length; index++) {
    const unit = units[index]
    if (value < 1024 || index === units.length - 1) return `${value.toFixed(1)} ${unit}`
    value /= 1024
  }
  return `${bytes} B`
}

function usage(): string {
  return [
    "Usage:",
    "  flywheel events maintain [options]",
    "",
    "Options:",
    "      --stats                       Report store size, free pages, top event types, and retired-family rows.",
    "      --dry-run                     Report what --prune-retired would delete. Writes nothing, also with an option that writes.",
    "      --prune-retired               Delete all rows of retired fact families, then run thresholded vacuum.",
    "      --prune-superseded            Delete rows a newer row of the same live value replaced, as the retention registry declares, and the stored content that nothing names, then run thresholded vacuum.",
    "      --vacuum                      Copy the store into a new file that takes its place, when enough of it is free pages.",
    "      --build-request-index         Build the request-id index that stores created before it lack. Safe to re-run.",
    "      --full                        Run stats, both prunes, thresholded vacuum, then the request-id index build.",
    "      --force                       Bypass vacuum thresholds when used with --vacuum or --full.",
    "      --json                        Print one JSON object.",
    "  -h, --help                        Show this help.",
    "",
    "Every option that writes refuses while a Flywheel process has the project open,",
    "and keeps the project from opening until it finishes.",
    "Each prune, --full, and a --vacuum that copies the store also need free disk space for one copy of the store's live data.",
  ].join("\n")
}
