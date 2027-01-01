#!/usr/bin/env bun

import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { usageError } from "../../infra/diagnostics/usage-error.js"
import { startHardExitClock } from "../../infra/process/workers/hard-exit-clock.js"
import { listEventTypes, requestIndexMissing, rowActor, rowTimestamp, rowType, searchEvents, type EventSearchQuery } from "../../infra/substrate/store/search/event-search.js"
import { analyzeStreamGaps, formatStreamGapReport } from "../../orchestration/session/diagnostics/provider-stream-gaps.js"
import { formatEventSearchMatch, formatEventTypeSummary, formatReconstruction } from "./event-search-format.js"
import { existsSync } from "node:fs"
import { openReadonlyEventReader } from "../../infra/substrate/store/sqlite-event-store.js"
import { resolveEventStoreDbFile } from "../../infra/platform/files/paths.js"
import type { ProjectFolders } from "../../infra/platform/files/directory-authorities.js"
import { openExistingStateDirectory, type ProjectStateDir } from "../../infra/platform/files/project-state-directory.js"
import { acquireProjectStateGeneration, type ProjectStateLease } from "../../orchestration/workspace-state/project-state-lease.js"
import { requireCurrentGeneration } from "../../orchestration/workspace-state/workspace-state-generation.js"
import { loadProviderRequestAuditFromEvents } from "../../orchestration/session/diagnostics/provider-request-audit-projection.js"
import type { ProviderRequestPromptReconstruction } from "../../orchestration/agent-runtime/loop/provider-request-audit-reconstruction.js"
import { importComposing } from "../composition/module-registries.js"
import { type CliOptions, parseArgs, eventSearchUsage, timeoutMessage } from "./event-search-args.js"

type EventSearchOptions = CliOptions & Pick<ProjectFolders, "stateDir">

export async function runEventSearch(args: readonly string[], { projectRoot, stateDir }: ProjectFolders): Promise<void> {
  const parsed = parseArgs([...args])
  if (!parsed.ok) {
    console.error(usageError(parsed.error.message, "flywheel events search"))
    process.exitCode = 1
    return
  }
  const options: EventSearchOptions = { ...parsed.options, stateDir }
  if (options.help) {
    console.log(eventSearchUsage())
    return
  }
  // The work is synchronous native SQLite and file reads, so only a clock on
  // another thread can bound it.
  const clock = startHardExitClock(options.timeoutSeconds * 1_000, timeoutMessage(options))
  let lease: ProjectStateLease | undefined
  try {
    // Even the request-index hint opens SQLite. A log-only project needs no store.
    const dbPath = resolveEventStoreDbFile(stateDir)
    if (existsSync(dbPath)) {
      const flywheel = openExistingStateDirectory(stateDir)
      if (!flywheel) throw new Error(`this project holds no Flywheel state: ${projectRoot}`)
      const generation = acquireProjectStateGeneration(flywheel)
      lease = generation
      requireCurrentGeneration(flywheel, dbPath, generation.otherOwnersLive)
      lease = generation.downgrade()
    }

    if (options.listTypes) {
      printTypeSummary(options)
      return
    }

    if (options.gaps) {
      printGapAnalysis(options)
      return
    }

    if (options.count) {
      printCount(options)
      return
    }

    if (options.reconstructRequestId) {
      await printReconstruction(options, options.reconstructRequestId)
      return
    }

    printSearchResults(options)
  } catch (err) {
    console.error(errorMessage(err))
    process.exitCode = 1
  } finally {
    lease?.release()
    await clock.cancel()
  }
}

function printSearchResults(options: EventSearchOptions): void {
  printRequestIndexHint(options)
  // One match past the limit proves that the limit cut the result.
  const result = searchEvents({ ...toSearchQuery(options), limit: options.limit === 0 ? 0 : options.limit + 1 })
  if (!canSearch(result, options)) return

  const cut = options.limit > 0 && result.matches.length > options.limit
  const shown = cut ? result.matches.slice(0, options.limit) : result.matches
  const cutNotice = cut
    ? `Only the ${options.order === "asc" ? "oldest" : "newest"} ${shown.length} match(es) are shown; more exist. Use --limit 0 for every match${options.order === "asc" ? ", or --latest for the newest first" : ""}.`
    : undefined
  if (!options.json) console.log(`${shown.length} match(es) in ${describeSources(result)}${cutNotice === undefined ? "" : `\n${cutNotice}`}`)
  else if (cutNotice !== undefined) console.error(cutNotice)

  let previousTimestamp: number | undefined
  for (const row of shown) {
    const timestamp = rowTimestamp(row)
    // Under --latest rows run backwards in time; the gap stays a magnitude.
    const gapMs = options.showGapColumn && previousTimestamp !== undefined ? Math.abs(timestamp - previousTimestamp) : undefined
    console.log(formatEventSearchMatch(row, { json: options.json, gapMs }))
    previousTimestamp = timestamp
  }
}

function printCount(options: EventSearchOptions): void {
  printRequestIndexHint(options)
  const result = searchEvents({ ...toSearchQuery(options), limit: 0 })
  if (!canSearch(result, options)) return

  const field = options.countField
  if (!field) {
    console.log(options.json ? JSON.stringify({ count: result.matches.length }) : `${result.matches.length} match(es) in ${describeSources(result)}`)
    return
  }

  const counts = new Map<string, number>()
  for (const row of result.matches) {
    const key = (field === "type" ? rowType(row) : rowActor(row)) ?? "(none)"
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const [key, count] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(options.json ? JSON.stringify({ [field]: key, count }) : `${String(count).padStart(7)}  ${key}`)
  }
}

/** Before the search starts, because an unindexed request search across
 *  sessions can run into the timeout, which ends the process. */
function printRequestIndexHint(options: EventSearchOptions): void {
  if (!options.requestId || options.sessionId || !requestIndexMissing(options.stateDir)) return
  console.error("The request-id index is not built; run `flywheel events maintain --build-request-index` while the project is closed for fast --request searches.")
}

function printTypeSummary(options: EventSearchOptions): void {
  const result = listEventTypes(toSearchQuery(options))
  if (!canSearch(result, options)) return

  if (options.json) {
    for (const type of result.types) console.log(JSON.stringify(type))
    return
  }

  console.log(`${result.types.length} event type(s) in ${describeSources(result)}`)
  for (const type of result.types) console.log(formatEventTypeSummary(type))
}

interface SearchedSources {
  dbPath: string
  logDir: string
  storeFound: boolean
  logFilesFound: boolean
}

/** Whether a merged mode can report on the sources it found. Without the
 *  store it reports on the debug log alone, after one notice that says so,
 *  unless --around needs the store's positions for its window. */
function canSearch(result: SearchedSources, options: EventSearchOptions): boolean {
  if (result.storeFound) return true
  if (!result.logFilesFound) {
    console.error(`No Flywheel SQLite event store found at ${result.dbPath} and no debug-log files under ${result.logDir}`)
    process.exitCode = 1
    return false
  }
  if (options.aroundPosition !== undefined) {
    console.error(`--around needs the Flywheel SQLite event store for its position window; none found at ${result.dbPath}`)
    process.exitCode = 1
    return false
  }
  console.error(`No Flywheel SQLite event store found at ${result.dbPath}; searching only the debug-log files.`)
  return true
}

function describeSources(result: SearchedSources): string {
  const sources = [
    ...(result.storeFound ? [result.dbPath] : []),
    ...(result.logFilesFound ? [`${result.logDir}/*.jsonl`] : []),
  ]
  return sources.join(" + ")
}

function printGapAnalysis(options: EventSearchOptions): void {
  const report = analyzeStreamGaps({
    stateDir: options.stateDir,
    sessionId: options.sessionId,
    requestId: options.requestId,
    sinceTimestamp: options.sinceTimestamp,
    untilTimestamp: options.untilTimestamp,
  })
  if (!report.storeFound) {
    printMissingStore(report.dbPath)
    return
  }
  console.log(formatStreamGapReport(report, { json: options.json }))
}

async function printReconstruction(options: EventSearchOptions, requestId: string): Promise<void> {
  if (!options.sessionId) throw new Error("--reconstruct requires --session <id>")
  const dbPath = resolveEventStoreDbFile(options.stateDir)
  if (!existsSync(dbPath)) {
    printMissingStore(dbPath)
    return
  }
  const result = await reconstructPromptForRequest({
    stateDir: options.stateDir,
    sessionId: options.sessionId,
    requestId,
  })
  console.log(formatReconstruction(requestId, result, { json: options.json }))
}

function printMissingStore(dbPath: string): void {
  console.error(`No Flywheel SQLite event store found at ${dbPath}`)
  process.exitCode = 1
}

function toSearchQuery(options: EventSearchOptions): EventSearchQuery {
  return {
    stateDir: options.stateDir,
    pattern: options.pattern,
    sessionId: options.sessionId,
    requestId: options.requestId,
    typePatterns: options.typePatterns,
    actor: options.actor,
    errorsOnly: options.errorsOnly,
    caseSensitive: options.caseSensitive,
    regex: options.regex,
    limit: options.limit,
    order: options.order,
    afterPosition: options.afterPosition,
    sinceTimestamp: options.sinceTimestamp,
    untilTimestamp: options.untilTimestamp,
    aroundPosition: options.aroundPosition,
    aroundRadius: options.aroundRadius,
  }
}

// Resolves the durable request audit reference, then folds the conversation tree
// back to the recorded leaf, or reads the messages that the request recorded
// itself, to recover the bytes the model saw. A workflow
// member records its audit facts on `workflow:<id>`, so both aggregates feed
// the fold in position order.
async function reconstructPromptForRequest(
  request: { stateDir: ProjectStateDir; sessionId: string; requestId: string },
): Promise<ProviderRequestPromptReconstruction> {
  // Only a reconstruction reads the module catalog, so only it loads the registries (ARCH-STRUCTURE-012).
  const { reconstructProviderRequestPrompt } = await importComposing(() => import("../../orchestration/agent-runtime/loop/provider-request-audit-reconstruction.js"))
  // A read-only connection: a search never creates, migrates, or writes the store.
  const store = openReadonlyEventReader(resolveEventStoreDbFile(request.stateDir))
  try {
    const sessionEvents = [
      ...store.read({ aggregateId: `session:${request.sessionId}` }),
      ...store.read({ aggregateId: `workflow:${request.sessionId}` }),
    ].sort((left, right) => left.position - right.position)
    const entries = loadProviderRequestAuditFromEvents(sessionEvents)
    const entry = entries.find((candidate) => candidate.requestId === request.requestId)
    if (!entry) {
      throw new Error(`no provider request ${request.requestId} in session ${request.sessionId}`)
    }
    return await reconstructProviderRequestPrompt({ entry, store, sessionEvents })
  } finally {
    store.close()
  }
}
