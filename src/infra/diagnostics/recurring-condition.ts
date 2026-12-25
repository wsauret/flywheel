import { randomUUID } from "node:crypto"
import { DebugLog, formatDebugLogLine } from "./debug-log.js"
import { launchStamp } from "./log-file.js"
import type { Log } from "./log.js"
import { openContainedDirectory } from "../platform/files/descriptor-directory.js"
import type { ContainedDirectory } from "../platform/files/descriptor-directory/descriptor-directory-contract.js"
import { directoryComponents } from "../platform/files/write-file-under.js"
import { LOG_DIR } from "../platform/files/paths.js"
import { PRIVATE_FILE_MODE } from "../platform/files/private-path.js"

/** What one complete pass found of a condition that every pass meets again,
 *  such as history that this build cannot read. */
export interface RecurringConditionReport {
  readonly level: "WARN" | "ERROR"
  /** The session the record is filed under: the first one the pass found. */
  readonly sessionId?: string
  /** Names every identity the pass found, also those `fields` does not
   *  list, so that a different digest is a different condition. */
  readonly digest: string
  readonly fields: { readonly [key: string]: unknown }
}

interface RecurringConditionInput {
  readonly projectRoot: string
  /** The condition's name in its file names: lowercase words and dashes. */
  readonly condition: string
  readonly message: string
  readonly clearedMessage: string
  readonly log: Pick<Log.Logger, "prepare" | "info" | "warn" | "error">
  /** Undefined when the pass found the condition no longer present. */
  readonly report: RecurringConditionReport | undefined
}

/** A bound on the read: a summary record holds a few kilobytes. */
const MAX_RECORD_BYTES = 256 * 1024

const DIGEST = /^[0-9a-f]{64}$/

/** What a summary keeps from the passes before it. Nothing else of a stored
 *  record is trusted; every other field comes from the current pass. */
interface StoredSummary {
  readonly digest: string
  readonly firstSeen: number
  readonly repeatScans: number
}

/** Records a condition that every pass of a recurring job finds again as
 *  one summary in the project log, also across launches (ARCH-RUNTIME-077).
 *  The summary is one `log.<level>` line in a `.jsonl` file of its own in the
 *  project log directory, so `events search` finds it and retention removes
 *  it like any closed log file. A pass that finds the same digest replaces
 *  the line with one whose `repeatScans` counts the passes after the first,
 *  and whose `firstSeen` and `ts` are the first and the latest observation.
 *  A different digest keeps the old line as an ordinary closed log file and
 *  starts a new summary. A pass that finds the condition gone closes the
 *  summary the same way and records one INFO; a later clean pass writes
 *  nothing. A missing or unreadable summary starts a fresh count.
 *
 *  It writes only while this thread's log has a destination that admits the
 *  record. A summary that cannot be read or written never fails the caller:
 *  the pass then records its summary, or the failure to close one, once
 *  through `log` instead. */
export function recordRecurringCondition(input: RecurringConditionInput): void {
  const { condition, report, log } = input
  if (!DebugLog.isOpen()) return
  const active = `recurring-${condition}.jsonl`
  let directory: ContainedDirectory | undefined
  try {
    directory = openContainedDirectory(input.projectRoot, directoryComponents(LOG_DIR))
    const stored = parseStoredSummary(directory.readFile(active, MAX_RECORD_BYTES))
    if (report === undefined) {
      if (stored === undefined) return
      directory.renameInto(active, directory, closedName(condition))
      log.info(input.clearedMessage, { condition, ...stored })
      return
    }
    const repeating = stored?.digest === report.digest
    const record = log.prepare(report.level, input.message, {
      ...report.fields,
      sessionId: report.sessionId,
      condition,
      digest: report.digest,
      firstSeen: repeating ? stored.firstSeen : Date.now(),
      repeatScans: repeating ? stored.repeatScans + 1 : 0,
    })
    const line = record && formatDebugLogLine(record)
    if (!line) return
    if (stored !== undefined && !repeating) directory.renameInto(active, directory, closedName(condition))
    // A pending file that a killed process left would refuse the exclusive
    // create of every later publication.
    const pending = `recurring-${condition}.pending`
    directory.removeFile(pending)
    directory.publishFileThrough(pending, active, line, PRIVATE_FILE_MODE)
  } catch (error) {
    const failure = { condition, summaryRecord: "unavailable", reason: failureKind(error) }
    if (report === undefined) log.warn("recurring condition summary could not be closed", failure)
    else log[report.level === "ERROR" ? "error" : "warn"](input.message, { ...report.fields, sessionId: report.sessionId, digest: report.digest, ...failure })
  } finally {
    directory?.close()
  }
}

/** The name a closed summary keeps: an ordinary closed log file, ordered by
 *  its close among the others, which names no live writer. */
function closedName(condition: string): string {
  return `${launchStamp(new Date())}-recurring-${condition}-${randomUUID()}.jsonl`
}

function parseStoredSummary(bytes: Buffer | undefined): StoredSummary | undefined {
  if (bytes === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(bytes.toString("utf8"))
  } catch {
    return undefined
  }
  const payload = typeof value === "object" && value !== null && "payload" in value ? value.payload : undefined
  if (typeof payload !== "object" || payload === null) return undefined
  const digest = "digest" in payload ? payload.digest : undefined
  const firstSeen = "firstSeen" in payload ? payload.firstSeen : undefined
  const repeatScans = "repeatScans" in payload ? payload.repeatScans : undefined
  if (typeof digest !== "string" || !DIGEST.test(digest)) return undefined
  if (typeof firstSeen !== "number" || !Number.isFinite(firstSeen)) return undefined
  if (typeof repeatScans !== "number" || !Number.isSafeInteger(repeatScans) || repeatScans < 0) return undefined
  return { digest, firstSeen, repeatScans }
}

/** A failure's code or class, never its message, which can name a path. */
function failureKind(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") return error.code
  return error instanceof Error ? error.constructor.name : typeof error
}
