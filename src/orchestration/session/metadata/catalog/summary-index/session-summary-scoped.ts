import { Database } from "bun:sqlite"

import { createOrderedLane } from "../../../../../infra/async/ordered-lane.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import { CorruptEventRowError, type AsyncEventReadSurface, type StoredFact } from "../../../../../infra/substrate/store/event-store-types.js"
import { BUDGET_FACT_TYPES } from "../../../runtime-facts/budget-projection.js"
import { ancestryFactTypes, foldSummaryEvent, OWN_SUMMARY_FACT_TYPES, readSessionSummary, summaryInputs, type SessionSummary } from "./session-summary-fold.js"
import { createSessionSummaryTables, readCountedSubtree, readCountingParents } from "./session-summary-index-sql.js"
import { readSummaryTokens } from "./session-summary-metrics.js"
import { createReplayLocalSummaries } from "./session-summary-replay-cache.js"

const log = Log.create({ service: "session-summary-index" })

type HistoryRow = StoredFact | CorruptEventRowError

const BUDGET_TYPE_NAMES: readonly string[] = BUDGET_FACT_TYPES
/** How many sessions one page of a first fold can cover. Each page sorts what
 *  is left of its group, so a group stays small beside a whole subtree. */
const SESSIONS_PER_GROUP = 16

const rowOf = (event: HistoryRow) => event instanceof CorruptEventRowError ? event.row : event

/** The exact totals of the sessions that someone asked for, while the durable
 *  index rebuilds (ARCH-SUBSTRATE-053). They live in memory and are never saved. */
export interface ScopedSummaries {
  /** The last exact totals of a session, which new facts can have passed, or
   *  undefined for a session that no `fold` answered. */
  known(sessionId: string): SessionSummary | undefined
  /** The exact totals of a session through a position captured after this
   *  call, or undefined once `discard` ends them. Calls run one at a time, in order. */
  fold(sessionId: string): Promise<SessionSummary | undefined>
  /** The same fold, with its token buckets read before another call advances it. */
  foldTokens(sessionId: string): Promise<ReturnType<typeof readSummaryTokens> | undefined>
  /** Resolves once no session is folded for the first time or waits for that. */
  opened(): Promise<void>
  /** Ends every total and every fold at once. */
  discard(): void
  /** Resolves once no fold reads the source. */
  settled(): Promise<void>
}

export function createScopedSummaries(source: AsyncEventReadSurface, yieldToNextTask: () => Promise<void>): ScopedSummaries {
  const lane = createOrderedLane()
  const known = new Map<string, SessionSummary>()
  const opening = new Set<Promise<SessionSummary | undefined>>()
  let tables: ScopedTables | undefined
  let discards = 0

  function endTables(): void {
    tables?.close()
    tables = undefined
  }

  async function foldNext(sessionId: string, life: number): Promise<SessionSummary | undefined> {
    const ended = () => life !== discards
    if (ended()) return undefined
    const upper = await source.capturePosition()
    if (ended()) return undefined
    tables ??= openScopedTables(source, yieldToNextTask)
    try {
      const summary = await tables.fold(sessionId, upper)
      if (!summary || ended()) return undefined
      known.set(sessionId, summary)
      return summary
    } catch (error) {
      if (ended()) return undefined
      // A half-folded page cannot be trusted. The next call starts again.
      endTables()
      throw error
    }
  }

  return {
    known: (sessionId) => known.get(sessionId),
    fold(sessionId) {
      const life = discards
      const folded = lane.run(() => foldNext(sessionId, life))
      if (!known.has(sessionId)) {
        opening.add(folded)
        const opened = () => { opening.delete(folded) }
        void folded.then(opened, opened)
      }
      return folded
    },
    foldTokens(sessionId) {
      const life = discards
      return lane.run(async () => {
        const summary = await foldNext(sessionId, life)
        if (!summary) return undefined
        if (!summary.budget) throw new Error("Some session records could not be read.")
        return tables?.tokens(sessionId)
      })
    },
    async opened() {
      while (opening.size > 0) await Promise.allSettled(opening)
    },
    discard() {
      discards++
      endTables()
      known.clear()
    },
    settled: () => lane.settled(),
  }
}

type ScopedTables = ReturnType<typeof openScopedTables>

/** The index's own fold over its own tables in memory, fed with the launch
 *  tree of the whole project and the usage of the sessions held. The order
 *  differs from the durable index: the tree first, then each session's facts
 *  in position order. The totals do not, because usage adds up the same way
 *  however the tree was built. It reads no deletions: a counted session is
 *  deleted only with its owner, and nobody asks for a deleted chat.
 *
 *  `close` can come during any read, so each step that awaited one checks
 *  `closed` before it touches the tables. */
function openScopedTables(source: AsyncEventReadSurface, yieldToNextTask: () => Promise<void>) {
  const db = new Database(":memory:")
  createSessionSummaryTables(db)
  const local = createReplayLocalSummaries(db)
  const ancestryTypes = ancestryFactTypes()
  /** The sessions someone asked for. Their own values are folded too. */
  const held = new Set<string>()
  /** The sessions whose usage is folded: the held ones and all they count. */
  const counted = new Set<string>()
  let through = 0
  let closed = false

  /** Folds these events, and names the sessions that they placed in the launch tree. */
  const foldAll = db.transaction((events: readonly HistoryRow[]): readonly string[] =>
    events.flatMap((event) => foldSummaryEvent(db, local, event) ?? []))

  /** Whether an event after `through` belongs to the totals held here. */
  function feeds(event: HistoryRow): boolean {
    const { type, aggregateId } = rowOf(event)
    const sessionId = aggregateId.startsWith("session:") ? aggregateId.slice("session:".length) : aggregateId
    return (BUDGET_TYPE_NAMES.includes(type) ? counted : held).has(sessionId)
  }

  /** The aggregate that holds a session's own facts. A workflow run counts
   *  as a session under the id of its own aggregate. */
  const aggregateOf = (sessionId: string): string => sessionId.includes(":") ? sessionId : `session:${sessionId}`

  /** Folds the facts of these types that the sessions stored up to `through`,
   *  and says how many. */
  async function foldHistory(sessionIds: readonly string[], types: readonly string[]): Promise<number> {
    let facts = 0
    for (let start = 0; start < sessionIds.length; start += SESSIONS_PER_GROUP) {
      const query = { aggregateIds: sessionIds.slice(start, start + SESSIONS_PER_GROUP).map(aggregateOf), types }
      for (let after = 0; after < through;) {
        const page = await source.readPage(query, through, after, true, "deferred")
        if (closed) return facts
        foldAll(page.facts)
        facts += page.facts.length
        after = page.continuationPosition ?? through
        await yieldToNextTask()
        if (closed) return facts
      }
    }
    return facts
  }

  /** Folds the usage of `sessionId` and of all it counts, except what is
   *  folded already. */
  async function count(sessionId: string): Promise<{ readonly descendants: number; readonly facts: number }> {
    const subtree = readCountedSubtree(db, sessionId)
    const added = subtree.filter((member) => !counted.has(member))
    const facts = await foldHistory(added, BUDGET_FACT_TYPES)
    for (const member of added) counted.add(member)
    return { descendants: subtree.length - 1, facts }
  }

  /** Reads every fact through `upper` that the held totals depend on. */
  async function advance(upper: number): Promise<void> {
    const started = performance.now()
    const opens = through === 0
    let facts = 0
    while (through < upper) {
      // With no session held, only the launch tree is of use.
      const page = await source.readPage({ types: held.size === 0 ? ancestryTypes : summaryInputs() }, upper, through, true, "deferred")
      if (closed) return
      for (const sessionId of foldAll(page.facts.filter((event) => ancestryTypes.includes(rowOf(event).type)))) {
        // A child can join a held session after its own facts were stored.
        if (counted.has(sessionId) || !readCountingParents(db, sessionId).some((parentId) => counted.has(parentId))) continue
        await count(sessionId)
        if (closed) return
      }
      foldAll(page.facts.filter((event) => !ancestryTypes.includes(rowOf(event).type) && feeds(event)))
      facts += page.facts.length
      through = page.continuationPosition ?? upper
      if (through < upper) await yieldToNextTask()
      if (closed) return
    }
    if (opens) log.info("session launch tree read for the totals of open sessions", { facts, throughPosition: through, durationMs: Math.round(performance.now() - started) })
  }

  /** Folds a session with all it counts for the first time. */
  async function hold(sessionId: string): Promise<void> {
    const started = performance.now()
    const { descendants, facts } = await count(sessionId)
    if (closed) return
    const own = await foldHistory([sessionId], OWN_SUMMARY_FACT_TYPES)
    if (closed) return
    held.add(sessionId)
    log.info("open session totals recalculated", { sessionId, descendants, facts: facts + own, throughPosition: through, durationMs: Math.round(performance.now() - started) })
  }

  return {
    /** The totals of a session through `upper`, or undefined after `close`. */
    async fold(sessionId: string, upper: number): Promise<SessionSummary | undefined> {
      await advance(upper)
      if (!closed && !held.has(sessionId)) await hold(sessionId)
      return closed ? undefined : readSessionSummary(db, sessionId)
    },
    tokens: (sessionId: string) => readSummaryTokens(db, sessionId),
    close() {
      closed = true
      db.close()
    },
  }
}
