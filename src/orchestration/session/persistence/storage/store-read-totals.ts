import { Schema } from "effect"
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../../infra/diagnostics/operation-log.js"
import type { AsyncEventReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { READ_AGE_LIMITS_MS, type ScopeReads, type StoreReadCounter } from "../../../../infra/diagnostics/store-read-counter.js"
import { createSessionMetadataProjection, sessionMetadataStateOf, type PerSessionMetadataState } from "../../metadata/session-metadata-projection.js"

const REPORT_INTERVAL_MS = 3_600_000

const log = Log.create({ service: "store-read-totals" })

/** One count for each age bucket of `READ_AGE_LIMITS_MS`, in its order. */
const ByAgeSchema = Schema.Array(Schema.Number)
const FamilyReadsSchema = Schema.Struct({ rows: ByAgeSchema, bytes: ByAgeSchema })
const ContentReadsSchema = Schema.Struct({ rows: Schema.Number, bytes: Schema.Number })

const KindReadsSchema = Schema.Struct({
  /** The sessions read, by the age of the newest fact row that a read of the session returned. */
  sessions: ByAgeSchema,
  families: Schema.Record(Schema.String, FamilyReadsSchema),
  content: Schema.Struct({ text: ContentReadsSchema, node: ContentReadsSchema }),
})
type KindReads = typeof KindReadsSchema.Type

/** The payload of an `event_store.reads.counted` record. */
export const StoreReadTotalsSchema = Schema.Struct({
  role: Schema.Literals(["state", "history"]),
  /** The account's history Worker writes the records of every project to one log. */
  projectRoot: Schema.String,
  windowMs: Schema.Number,
  /** By session kind. `deleted` is a deleted session, `workspace` is every read that names no aggregate or session,
   *  and `unknown` is a session whose metadata does not read. */
  kinds: Schema.Record(Schema.String, KindReadsSchema),
})
type StoreReadTotals = typeof StoreReadTotalsSchema.Type

/** The reads of one session kind, summed in place over many sessions or records. */
export interface KindTotals {
  sessions: KindReads["sessions"]
  readonly families: Map<string, typeof FamilyReadsSchema.Type>
  content: KindReads["content"]
}

function sum(left: readonly number[], right: readonly number[]): number[] {
  return left.map((count, index) => count + (right[index] ?? 0))
}

function sumContent(left: KindReads["content"]["text"], right: KindReads["content"]["text"]): KindReads["content"]["text"] {
  return { rows: left.rows + right.rows, bytes: left.bytes + right.bytes }
}

/** Adds `reads` to the totals of `kind`. */
export function addKindReads(totals: Map<string, KindTotals>, kind: string, reads: KindReads): void {
  const total = totals.get(kind)
  if (!total) {
    totals.set(kind, { ...reads, families: new Map(Object.entries(reads.families)) })
    return
  }
  total.sessions = sum(total.sessions, reads.sessions)
  total.content = { text: sumContent(total.content.text, reads.content.text), node: sumContent(total.content.node, reads.content.node) }
  for (const [family, { rows, bytes }] of Object.entries(reads.families)) {
    const known = total.families.get(family)
    total.families.set(family, known ? { rows: sum(known.rows, rows), bytes: sum(known.bytes, bytes) } : { rows, bytes })
  }
}

function kindReads(scope: ScopeReads, isSession: boolean): KindReads {
  const countsSession = isSession && scope.families.size > 0
  return {
    sessions: READ_AGE_LIMITS_MS.map((limitMs) => countsSession && limitMs === scope.newestLimitMs ? 1 : 0),
    families: Object.fromEntries([...scope.families].map(([family, ages]) => [family, { rows: ages.map((age) => age.rows), bytes: ages.map((age) => age.bytes) }])),
    content: scope.content,
  }
}

/** A workflow run has no session metadata, so its aggregate names it. */
function kindOf(metadata: PerSessionMetadataState, sessionId: string, scope: ScopeReads): string {
  const { sessions, deleted } = sessionMetadataStateOf(metadata, sessionId)
  if (deleted[sessionId]) return "deleted"
  return sessions[sessionId]?.kind ?? (scope.aggregateFamilies.has("workflow") ? "workflow" : "unknown")
}

interface StoreReadReport {
  /** Writes the last record. Await it before the store closes; it never rejects. */
  close(): Promise<void>
}

/** Writes what `counter` counted as one `event_store.reads.counted` record per hour that had reads, when a window
 *  reaches the session limit, and at close (ARCH-SUBSTRATE-058). `reader` is the owner's projection reader: its
 *  session list already holds the metadata fold that names each session's kind. The lookup is not counted. One that
 *  fails is recorded, and the next record holds the counts of its window. */
export function reportStoreReads({ counter, reader, role, projectRoot }: Pick<StoreReadTotals, "role" | "projectRoot"> & {
  readonly counter: StoreReadCounter
  readonly reader: AsyncEventReadSurface
}): StoreReadReport {
  async function report(): Promise<void> {
    // Without a session read there is no kind to look up, and the window is taken in this same turn.
    const metadata = counter.holdsSessions() ? await counter.uncounted(() => createSessionMetadataProjection(reader).replay()) : undefined
    const window = counter.take()
    // Two reports can wait for the same lookup, such as the close and an hourly one; the first one takes the window.
    if (!window) return
    const totals = new Map<string, KindTotals>()
    if (metadata) for (const [sessionId, scope] of window.sessions) addKindReads(totals, kindOf(metadata, sessionId, scope), kindReads(scope, true))
    if (window.workspace.families.size > 0) addKindReads(totals, "workspace", kindReads(window.workspace, false))
    const kinds = Object.fromEntries([...totals].map(([kind, total]) => [kind, { ...total, families: Object.fromEntries(total.families) }]))
    DebugLog.record({ type: "event_store.reads.counted", payload: { role, projectRoot, windowMs: window.windowMs, kinds } satisfies StoreReadTotals })
  }
  const reportContained = (): Promise<void> => report().catch((error: unknown) => { recordBackgroundFailure(log, "store read report", { role, projectRoot }, error) })
  const timer = setInterval(() => { void reportContained() }, REPORT_INTERVAL_MS)
  timer.unref()
  // The microtask keeps the report out of the read that filled the window.
  counter.onSessionLimit = () => queueMicrotask(() => { void reportContained() })
  const close = (): Promise<void> => {
    clearInterval(timer)
    counter.onSessionLimit = undefined
    return reportContained()
  }
  return { close }
}
