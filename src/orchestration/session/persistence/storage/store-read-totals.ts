import { Schema } from "effect"
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../../infra/diagnostics/operation-log.js"
import { READ_AGE_LIMITS_MS, type ScopeReads, type StoreReadCounter } from "../../../../infra/diagnostics/store-read-counter.js"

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
  role: Schema.Literals(["state", "read", "history"]),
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

/** Names the kind of a session, or `deleted`, and nothing for a session it does not know. */
export type SessionKinds = Pick<ReadonlyMap<string, string>, "get">

/** A workflow run has no session metadata, so its aggregate names it. */
function kindOf(kinds: SessionKinds, sessionId: string, scope: ScopeReads): string {
  return kinds.get(sessionId) ?? (scope.aggregateFamilies.has("workflow") ? "workflow" : "unknown")
}

interface StoreReadReport {
  /** Writes the last record. Await it before the store closes; it never rejects. */
  close(): Promise<void>
}

/** Writes what `counter` counted as one `event_store.reads.counted` record per hour that had reads, when a window
 *  reaches the session limit, and at close (ARCH-SUBSTRATE-058). `sessionKinds` looks up the named sessions: an
 *  owner that lists sessions already holds the metadata fold that names each kind, and any other owner reads them.
 *  The lookup is not counted. One that fails is recorded, and the next record holds the counts of its window. */
export function reportStoreReads({ counter, sessionKinds, role, projectRoot }: Pick<StoreReadTotals, "role" | "projectRoot"> & {
  readonly counter: StoreReadCounter
  readonly sessionKinds: (sessionIds: readonly string[]) => Promise<SessionKinds>
}): StoreReadReport {
  async function report(): Promise<void> {
    // A read can add a session during a lookup. The window is taken in the turn that finds no session unnamed.
    const found = new Map<string, string | undefined>()
    for (let unnamed = counter.sessionIds(); unnamed.length > 0; unnamed = counter.sessionIds().filter((id) => !found.has(id))) {
      const sessionIds = unnamed
      const kinds = await counter.uncounted(() => sessionKinds(sessionIds))
      for (const id of sessionIds) found.set(id, kinds.get(id))
    }
    const window = counter.take()
    if (!window) return
    const totals = new Map<string, KindTotals>()
    for (const [sessionId, scope] of window.sessions) addKindReads(totals, kindOf(found, sessionId, scope), kindReads(scope, true))
    if (window.workspace.families.size > 0) addKindReads(totals, "workspace", kindReads(window.workspace, false))
    const kinds = Object.fromEntries([...totals].map(([kind, total]) => [kind, { ...total, families: Object.fromEntries(total.families) }]))
    DebugLog.record({ type: "event_store.reads.counted", payload: { role, projectRoot, windowMs: window.windowMs, kinds } satisfies StoreReadTotals })
  }
  let reported = Promise.resolve()
  /** Reports run one at a time, so the report of the close ends last and no lookup outlives the store. */
  const reportContained = (): Promise<void> => {
    reported = reported.then(report).catch((error: unknown) => { recordBackgroundFailure(log, "store read report", { role, projectRoot }, error) })
    return reported
  }
  const timer = setInterval(() => { void reportContained() }, REPORT_INTERVAL_MS)
  timer.unref()
  // The report starts in a microtask, so the read that filled the window first counts all of its rows.
  counter.onSessionLimit = () => { void reportContained() }
  const close = (): Promise<void> => {
    clearInterval(timer)
    counter.onSessionLimit = undefined
    return reportContained()
  }
  return { close }
}
