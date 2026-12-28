import { Option, Schema } from "effect"
import { listDebugLogFiles, resolveDebugLogDirectory, RETENTION_AGE_MS, scanDebugLogFiles } from "../../../../infra/diagnostics/debug-log.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import { resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import { parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { CorruptEventRowError } from "../../../../infra/substrate/store/event-store-types.js"
import { openReadonlyEventReader } from "../../../../infra/substrate/store/sqlite-event-store.js"
import { READ_AGE_LIMITS_MS } from "../../../../infra/diagnostics/store-read-counter.js"
import { withStoreHeld } from "../../../workspace-state/project-state-lease.js"
import type { CliVerb } from "../../../module-contract/cli-contribution.js"
import { decodeSessionMetadataFactForReplay } from "../../../session/metadata/session-metadata-facts.js"
import { addKindReads, StoreReadTotalsSchema, type KindTotals } from "../../../session/persistence/storage/store-read-totals.js"

const DAY_MS = 86_400_000

/** The ages that the report compares with: every bucket limit from one day up. */
const REPORTED_AGES_MS = READ_AGE_LIMITS_MS.filter((limitMs) => limitMs >= DAY_MS && limitMs < Infinity)

/** `flywheel dev reads`: how often the project's Workers read old stored history, from the diagnostic records of the
 *  days that the log keeps, and how often an idle chat was opened again, from the store's session facts. */
export const readsVerb: CliVerb = {
  syntax: "reads",
  description: "Report how often stored history is read again by its age, and how often an idle session is opened again.",
  readsProjectData: true,
  run: (_args, { directories }) => { reportReads(directories) },
}

export function reportReads(directories: Pick<StartupDirectories, "projectRoot" | "stateDir" | "userDataRoot">): void {
  const { roles, kinds, days, unreadable } = readRecords(directories)
  console.log(`Reads of stored history in ${directories.projectRoot}`)
  for (const [role, { records, from, to }] of roles) {
    console.log(`${role}: ${records} ${records === 1 ? "record" : "records"}, ${minute(from)} to ${minute(to)} UTC (${((to - from) / DAY_MS).toFixed(1)} days)`)
  }
  if (unreadable > 0) console.log(`${unreadable} ${unreadable === 1 ? "record could not be read and is" : "records could not be read and are"} not counted.`)
  if (kinds.size === 0) console.log(`No reads are recorded for the last ${RETENTION_AGE_MS / DAY_MS} days.`)
  else {
    const ages = REPORTED_AGES_MS.map((limitMs) => `>${limitMs / DAY_MS}d`)
    printTable([["kind", "family", "rows", "MB", ...ages], ...kindRows(kinds)], 2)
    console.log("(sessions) counts a session once per record, by the age of its newest row read.")
    printTable([["day (UTC)", "rows", "MB", ...ages], ...[...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, { rows, bytes }]) => [day, ...cells(rows, total(bytes))])], 1)
  }
  console.log(`\n${withStoreHeld(directories.stateDir, () => reopenedChats(directories.stateDir))}`)
}

interface RolePeriod {
  readonly records: number
  readonly from: number
  readonly to: number
}

interface ByAge {
  readonly rows: readonly number[]
  readonly bytes: readonly number[]
}

/** The project's state Worker and read Worker write to the project's log. The account's history Worker serves every project and writes
 *  to the account's log. */
function readRecords({ projectRoot, stateDir, userDataRoot }: Pick<StartupDirectories, "projectRoot" | "stateDir" | "userDataRoot">) {
  const files = [...new Set([resolveDebugLogDirectory({ stateDir }), resolveDebugLogDirectory({ userDataRoot })])].flatMap(listDebugLogFiles)
  const roles = new Map<string, RolePeriod>()
  const kinds = new Map<string, KindTotals>()
  const days = new Map<string, ByAge>()
  const cutoff = Date.now() - RETENTION_AGE_MS
  let unreadable = 0
  for (const { ts, payload } of scanDebugLogFiles(files, { types: ["event_store.reads.counted"], sinceTimestamp: cutoff })) {
    const totals = Option.getOrUndefined(Schema.decodeUnknownOption(StoreReadTotalsSchema)(payload))
    if (!totals) {
      unreadable += 1
      continue
    }
    if (totals.projectRoot !== projectRoot) continue
    // A window continues over idle hours, so the first one can start before the cutoff.
    const from = Math.max(cutoff, ts - totals.windowMs)
    const period = roles.get(totals.role) ?? { records: 0, from, to: ts }
    roles.set(totals.role, { records: period.records + 1, from: Math.min(period.from, from), to: Math.max(period.to, ts) })
    const day = new Date(ts).toISOString().slice(0, 10)
    for (const [kind, reads] of Object.entries(totals.kinds)) {
      addKindReads(kinds, kind, reads)
      days.set(day, Object.values(reads.families).reduce(addByAge, days.get(day) ?? { rows: [], bytes: [] }))
    }
  }
  return { roles, kinds, days, unreadable }
}

function addByAge(left: ByAge, right: ByAge): ByAge {
  return { rows: right.rows.map((count, age) => count + (left.rows[age] ?? 0)), bytes: right.bytes.map((count, age) => count + (left.bytes[age] ?? 0)) }
}

/** The kinds and their families, the most rows first. A name in parentheses is not a fact family. */
function kindRows(kinds: ReadonlyMap<string, KindTotals>): string[][] {
  return [...kinds].map(([kind, { sessions, families, content }]) => {
    const facts = [...families].sort(([, a], [, b]) => total(b.rows) - total(a.rows))
    const rows = [
      ...facts.map(([family, { rows: counts, bytes }]) => [kind, family, ...cells(counts, total(bytes))]),
      ...([["(tool text)", content.text], ["(content nodes)", content.node]] as const)
        .flatMap(([name, { rows: count, bytes }]) => count === 0 ? [] : [[kind, name, String(count), megabytes(bytes), ...REPORTED_AGES_MS.map(() => "-")]]),
      ...(total(sessions) === 0 ? [] : [[kind, "(sessions)", ...cells(sessions)]]),
    ]
    return { rows, factRows: facts.reduce((sum, [, { rows: counts }]) => sum + total(counts), 0) }
  }).sort((a, b) => b.factRows - a.factRows).flatMap(({ rows }) => rows)
}

/** The count, the megabytes, and the share that is older than each reported age. */
function cells(counts: readonly number[], bytes?: number): string[] {
  const all = total(counts)
  return [String(all), bytes === undefined ? "-" : megabytes(bytes), ...REPORTED_AGES_MS.map((limitMs) => {
    const older = total(counts.slice(READ_AGE_LIMITS_MS.indexOf(limitMs) + 1))
    return all === 0 ? "-" : `${Math.round(older / all * 100)}%`
  })]
}

function total(counts: readonly number[]): number {
  return counts.reduce((sum, count) => sum + count, 0)
}

function megabytes(bytes: number): string {
  return (bytes / 1_000_000).toFixed(1)
}

function minute(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 16).replace("T", " ")
}

/** Prints `rows` under an empty line, the first `names` columns left-aligned and the counts right-aligned. */
function printTable(rows: readonly (readonly string[])[], names: number): void {
  const widths = (rows[0] ?? []).map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0)))
  const line = (row: readonly string[]) => row.map((cell, column) => column < names ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0)).join("  ")
  console.log(`\n${rows.map(line).join("\n")}`)
}

/** How often a chat became active again, by the time since its newest earlier fact, since the first chat whose creation
 *  fact reads. */
function reopenedChats(stateDir: ProjectStateDir): string {
  const store = openReadonlyEventReader(resolveEventStoreDbFile(stateDir))
  try {
    const chats = new Set<string>()
    const counts = REPORTED_AGES_MS.map(() => 0)
    let since: number | undefined
    for (const event of store.readTolerant({ types: ["session.created", "session.lifecycle.changed"] })) {
      if (event instanceof CorruptEventRowError) continue
      const fact = parseProjectionFact(event, decodeSessionMetadataFactForReplay)
      if (!fact) continue
      if (fact.type === "session.created" && fact.payload.kind === "chat") {
        since ??= event.timestamp
        chats.add(event.sessionId)
      }
      if (fact.type !== "session.lifecycle.changed" || fact.payload.lifecycleState !== "active" || !chats.has(event.sessionId)) continue
      const [previous] = store.readTolerant({ sessionId: event.sessionId, beforePosition: event.position, order: "desc", limit: 1 })
      if (!previous || previous instanceof CorruptEventRowError) continue
      const reached = REPORTED_AGES_MS.filter((limitMs) => event.timestamp - previous.timestamp >= limitMs).length
      if (reached > 0) counts[reached - 1] = (counts[reached - 1] ?? 0) + 1
    }
    const ranges = REPORTED_AGES_MS.map((limitMs, index) => {
      const next = REPORTED_AGES_MS[index + 1]
      return `${next === undefined ? `over ${limitMs / DAY_MS}` : `${limitMs / DAY_MS}-${next / DAY_MS}`}: ${counts[index] ?? 0}`
    })
    return `Sessions opened again, by idle days before${since === undefined ? "" : ` (since ${new Date(since).toISOString().slice(0, 10)})`}: ${ranges.join(", ")}`
  } finally {
    store.close()
  }
}
