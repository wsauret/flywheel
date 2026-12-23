import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { basename, dirname, resolve } from "node:path"

import { DebugLog } from "../../../../../infra/diagnostics/debug-log.js"
import { Log } from "../../../../../infra/diagnostics/log.js"
import type { AsyncEventReadSurface } from "../../../../../infra/substrate/store/event-store-types.js"
import { createReadQueue, type ReadQueue } from "../../../../../infra/substrate/projection/read-queue.js"
import { admitPrivateDatabaseFiles, ensurePrivateDirectoryUnder, ensurePrivateFile } from "../../../../../infra/platform/files/private-path.js"
import { applySqliteBusyTimeout, applySqliteDurabilityPragmas, isSqliteBusyError } from "../../../../../infra/platform/files/sqlite-durability.js"
import { createStartupTimeline } from "../../../../../infra/diagnostics/startup-timeline.js"
import { yieldToNextTask as defaultYieldToNextTask } from "../../../../../infra/process/task-scheduling.js"
import { storedDeletionFacts } from "../../session-metadata-projection.js"
import { tokensPerSecond } from "../session-generation-statistics.js"
import { createSettledDeletions } from "../stored-ownership.js"
import { foldSummaryEvent, readSessionSummary, sessionSummaryFactTypes, summaryInputs, type SessionSummary } from "./session-summary-fold.js"
import {
  endSessionSummaryRebuild,
  initializeSessionSummarySchema,
  readLastKnownTotals,
  readSummaryWatermark,
  resetSessionSummaryIndex,
  sessionSummaryRebuilds,
  updateSummaryWatermark,
  type SummaryReset,
} from "./session-summary-index-sql.js"
import { createReplayLocalSummaries } from "./session-summary-replay-cache.js"
import { createScopedSummaries } from "./session-summary-scoped.js"

const log = Log.create({ service: "session-summary-index" })

const WRITE_BUSY_TIMEOUT_MS = 5_000
/** The pause before a replay page tries the index's write lock again. A
 *  page commit takes a few milliseconds, so the lock is usually free by then. */
const PAGE_LOCK_RETRY_MS = 5

/** Commits one replay page and measures only the attempt that committed.
 *
 *  The account-history Worker and the executor-background Worker each replay
 *  this index through their own handle (ARCH-RUNTIME-011), so one Worker's page can
 *  meet the other's write lock. SQLite's busy handler would sleep this
 *  Worker's thread for that wait, in steps of the platform timer tick, and
 *  stop every read the Worker serves. The page therefore asks for the lock
 *  without a busy wait and waits for it asynchronously, within the same
 *  bound as a blocking wait; past that bound the busy error ends the replay. */
async function commitPage(db: Database, write: () => number): Promise<{ position: number; transactionMs: number; lockWaits: number }> {
  const deadline = performance.now() + WRITE_BUSY_TIMEOUT_MS
  for (let lockWaits = 0; ; lockWaits++) {
    const started = performance.now()
    applySqliteBusyTimeout(db, 0)
    try {
      const position = db.transaction(write).immediate()
      return { position, transactionMs: performance.now() - started, lockWaits }
    } catch (error) {
      if (!isSqliteBusyError(error) || performance.now() >= deadline) throw error
    } finally {
      applySqliteBusyTimeout(db, WRITE_BUSY_TIMEOUT_MS)
    }
    await Bun.sleep(PAGE_LOCK_RETRY_MS)
  }
}

export interface SessionSummaryRead {
  /** Ready when the totals of every requested session cover every fact stored
   *  before the read. While the read is loading, `summaries` holds what is
   *  known during a rebuild: exact totals that newer facts can have passed
   *  and, marked as updating, last known ones. A session it omits has no
   *  totals yet. */
  readonly status: "loading" | "ready"
  readonly throughPosition: number
  readonly summaries: ReadonlyMap<string, SessionSummary>
}

/** When a caller wants exact totals while the index rebuilds: `now` folds each
 *  session from its own facts, for a session that a client shows or a result
 *  that needs them, and `rebuilt` waits for the end of the rebuild. */
export type TotalsWanted = "now" | "rebuilt"

export interface SessionSummaryIndex {
  /** Runs one bounded head probe for each summary fact type plus a source-position capture, reads committed derived state, and starts stale replay without waiting for it. */
  readImmediate(sessionIds: readonly string[]): Promise<SessionSummaryRead>
  /** Resolves once every one of the sessions has exact totals, or this
   *  consumer is cancelled. An index that is only behind catches up for either
   *  kind of call. */
  waitForTotals(sessionIds: readonly string[], wanted: TotalsWanted): Promise<SessionSummaryRead>
  /** Replays through a primary-log position captured after this call. Calls
   *  made while a replay runs share the one replay that starts after it. */
  replay(): Promise<void>
  /** Stops this consumer. A replay stops after any accepted page commits and
   *  before the next page starts, once every consumer of its index stopped. */
  cancel(): void
  /** Stops this consumer, then releases it after every queued replay settles. */
  dispose(): Promise<void>
}

interface IndexOwner {
  readonly index: ReturnType<typeof createSessionSummaryIndex>
  readonly replays: ReadQueue<void>
  holds: number
  /** The consumers that hold this index and have not stopped. */
  active: number
}

const owners = new Map<string, IndexOwner>()

/** How often a process that does not own the rebuild looks whether it ended,
 *  while a caller waits for that. The look is one query of the local index. */
const REBUILD_CHECK_MS = 1_000

interface SessionSummaryIndexOptions {
  readonly shared?: boolean
  readonly yieldToNextTask?: () => Promise<void>
  /** Whether this process replays the whole history when the index must be
   *  rebuilt, which it does unless stated. Another process then ends the
   *  rebuild (ARCH-SUBSTRATE-053). Both catch up a current index. */
  readonly rebuilds?: boolean
  readonly rebuildCheckMs?: number
}

export function acquireSessionSummaryIndex(
  dbFile: string,
  source: AsyncEventReadSurface,
  options: SessionSummaryIndexOptions = {},
): SessionSummaryIndex {
  const key = resolve(dbFile)
  const yieldToNextTask = options.yieldToNextTask ?? defaultYieldToNextTask
  const rebuilds = options.rebuilds ?? true
  const rebuildCheckMs = options.rebuildCheckMs ?? REBUILD_CHECK_MS
  let owner = options.shared === false ? undefined : owners.get(key)
  if (!owner) {
    const index = createSessionSummaryIndex(key, source, yieldToNextTask, rebuilds)
    const created: IndexOwner = { index, replays: createReadQueue(() => index.replay(() => created.active === 0)), holds: 0, active: 0 }
    owner = created
    if (options.shared !== false) owners.set(key, owner)
  }
  owner.holds++
  owner.active++
  const held = owner
  const { index } = held
  let cancelled = false
  const stopped = Promise.withResolvers<void>()
  let disposal: Promise<void> | undefined

  const replay = (): Promise<void> => cancelled ? Promise.resolve() : held.replays.read()
  const startReplay = (): void => { void replay().catch(() => {}) }
  const cancel = (): void => {
    if (cancelled) return
    cancelled = true
    stopped.resolve()
    held.active--
    if (held.active === 0) index.scoped.discard()
  }

  const read = async (sessionIds: readonly string[]): Promise<SessionSummaryRead> => {
    const { watermark, stale } = await index.freshness()
    const ready = stale ? undefined : index.readReady(sessionIds)
    if (ready) return ready
    if (index.rebuilding()) return index.readRebuilding(sessionIds)
    return { status: "loading", throughPosition: stale ? watermark : 0, summaries: new Map() }
  }
  /** Whether this process brings the index to the head: it catches up a
   *  current one, and only the owner of a rebuild rebuilds. */
  const replays = (): boolean => rebuilds || !index.rebuilding()

  return {
    async readImmediate(sessionIds) {
      const result = await read(sessionIds)
      if (result.status === "loading" && replays()) startReplay()
      return result
    },
    async waitForTotals(sessionIds, wanted) {
      for (;;) {
        const result = await read(sessionIds)
        if (result.status === "ready" || cancelled) return result
        if (wanted === "now" && index.rebuilding()) {
          if (rebuilds) startReplay()
          const exact = await index.foldNow(sessionIds)
          if (exact) return exact
        } else if (replays()) {
          await replay()
          // A page that was accepted before the stop has committed.
          if (cancelled) return await read(sessionIds)
        } else await Promise.race([Bun.sleep(rebuildCheckMs), stopped.promise])
        await yieldToNextTask()
        if (cancelled) return result
      }
    },
    replay,
    cancel,
    dispose() {
      disposal ??= (async () => {
        cancel()
        // Waits for every queued replay. This wait never rejects, because a
        // failed replay already reached the caller that asked for it.
        await held.replays.settled()
        held.holds--
        if (held.holds === 0) {
          if (owners.get(key) === held) owners.delete(key)
          await index.scoped.settled()
          index.dispose()
        }
      })()
      return disposal
    },
  }
}

function createSessionSummaryIndex(dbFile: string, source: AsyncEventReadSurface, yieldToNextTask: () => Promise<void>, rebuilds: boolean) {
  const scoped = createScopedSummaries(source, yieldToNextTask)
  /** What this process folded of the rebuild that runs now. */
  let progress: { readonly startedAt: number; readonly fromPosition: number; facts: number } | undefined
  let writer: Database | undefined
  let reader: Database | undefined
  const timeline = createStartupTimeline({ owner: "session-summary-index", stages: ["open", "sourceHeads", "validatedWatermark", "readPage", "transaction", "yield", "readyRead"], context: { dbFile, pid: String(process.pid) } })
  let initial = true
  const finishInitial = (outcome: "ready" | "failed" | "incomplete") => {
    if (!initial) return
    initial = false
    timeline.finish(outcome)
  }

  function open(): Database {
    if (writer) return writer
    const end = initial ? timeline.begin("open") : undefined
    let db: Database | undefined
    try {
      const parent = dirname(dbFile)
      mkdirSync(dirname(parent), { recursive: true })
      ensurePrivateDirectoryUnder(dirname(parent), basename(parent))
      admitPrivateDatabaseFiles(dbFile)
      ensurePrivateFile(dbFile)
      const opened = new Database(dbFile)
      db = opened
      applySqliteDurabilityPragmas(opened, WRITE_BUSY_TIMEOUT_MS)
      const reset = opened.transaction(() => initializeSessionSummarySchema(opened)).immediate()
      if (reset) recordReset(reset.foundGeneration === reset.wantedGeneration ? "damaged" : "generation", reset)
      reader = new Database(dbFile, { readonly: true })
      writer = db
      end?.("ready")
      return db
    } catch (error) {
      end?.("failed")
      db?.close()
      throw error
    }
  }

  function recordReset(cause: "generation" | "damaged", reset: SummaryReset): void {
    log.info("session summary rebuild started", { cause, ...reset })
  }

  /** Whether the tables wait for a rebuild. The scoped totals end with it, in
   *  its owner and in each process that asks here. */
  function rebuilding(): boolean {
    open()
    const runs = reader !== undefined && sessionSummaryRebuilds(reader)
    if (!runs) scoped.discard()
    return runs
  }

  /** Ends a rebuild whose tables cover every summary fact through `relevant`.
   *  Another process can empty them at any time, so the transaction that ends
   *  the rebuild proves their position. */
  function endRebuild(relevant: number): void {
    if (!rebuilding()) return
    const db = open()
    db.transaction(() => { if ((readSummaryWatermark(db) ?? -1) >= relevant) endSessionSummaryRebuild(db) }).immediate()
    if (!rebuilding()) recordEnd(relevant)
  }

  function recordEnd(throughPosition: number): void {
    const { startedAt, fromPosition, facts } = progress ?? { startedAt: performance.now(), fromPosition: throughPosition, facts: 0 }
    progress = undefined
    log.info("session summary rebuild finished", { facts, fromPosition, throughPosition, durationMs: Math.round(performance.now() - startedAt) })
  }

  /** The turn between two pages of the history: whatever waits in this Worker
   *  runs first. The replay waits for the first fold of an open session, and
   *  never for a later one, so a chat that keeps working cannot stop it. */
  async function betweenPages(): Promise<void> {
    await yieldToNextTask()
    await scoped.opened()
  }

  const deletionTypes = storedDeletionFacts().types
  const settledDeletions = createSettledDeletions(source, deletionTypes, betweenPages)

  async function sourceHeads(): Promise<{ source: number; relevant: number; deletion: number }> {
    const end = initial ? timeline.begin("sourceHeads") : undefined
    try {
      const latestPosition = source.latestPosition
      if (!latestPosition) throw new Error("Session summary source must support descending LIMIT 1 head probes")
      // These durable probes run on every read because no owner can tell this
      // index that a summary fact committed: the index lives in a read-only
      // Worker that no store push reaches, and local, headless, and direct CLI
      // runtimes commit summary facts without a broadcast. Each probe is one
      // indexed descending LIMIT 1 query, so the cost stays constant as
      // history grows.
      const [sourcePosition, ...heads] = await Promise.all([
        source.capturePosition(),
        ...sessionSummaryFactTypes().map((type) => latestPosition.call(source, type)),
      ])
      end?.("ready", { heads: heads.length + 1 })
      const deletion = Math.max(0, ...heads.slice(-deletionTypes.length))
      return { source: sourcePosition, relevant: Math.max(0, ...heads), deletion }
    } catch (error) {
      end?.("failed")
      throw error
    }
  }

  async function validatedWatermark(sourcePosition: number): Promise<number> {
    const end = initial ? timeline.begin("validatedWatermark") : undefined
    try {
      const db = open()
      const watermark = readSummaryWatermark(db)
      if (watermark !== undefined && watermark <= sourcePosition) { end?.("ready"); return watermark }
      const reprobed = await source.capturePosition()
      if (watermark !== undefined && watermark <= reprobed) { end?.("ready"); return watermark }
      const result = db.transaction(() => {
        const observed = readSummaryWatermark(db)
        if (observed !== watermark && observed !== undefined) return observed
        return resetSessionSummaryIndex(db, { keepsTotals: false })
      }).immediate()
      end?.("ready", { rebuilds: 1 })
      if (typeof result === "number") return result
      recordReset("damaged", result)
      return 0
    } catch (error) {
      end?.("failed")
      throw error
    }
  }

  async function freshness(): Promise<{ watermark: number; stale: boolean }> {
    const heads = await sourceHeads()
    const watermark = await validatedWatermark(heads.source)
    const stale = heads.relevant > watermark
    if (!stale) endRebuild(heads.relevant)
    return { watermark, stale }
  }

  async function replay(cancelled: () => boolean): Promise<void> {
    const db = open()
    const heads = await sourceHeads()
    const upper = heads.source
    let position = await validatedWatermark(upper)
    if (heads.relevant <= position) return endRebuild(heads.relevant)
    if (rebuilding() && !rebuilds) return
    const deleted = await settledDeletions(Math.min(upper, heads.deletion))
    if (rebuilding()) progress ??= { startedAt: performance.now(), fromPosition: position, facts: 0 }
    const local = createReplayLocalSummaries(db)
    while (position < upper && !cancelled()) {
      // Wall time includes the intervals that the OS runs other work on this
      // core. Thread CPU time is the page's own work, which the page bounds.
      const taskStarted = performance.now()
      const taskCpuStarted = process.threadCpuUsage()
      const endRead = initial ? timeline.begin("readPage") : undefined
      let page: Awaited<ReturnType<AsyncEventReadSurface["readPage"]>>
      try {
        page = await source.readPage({ types: summaryInputs() }, upper, position, true)
        endRead?.("ready", { pages: 1, facts: page.facts.length })
      } catch (error) {
        endRead?.("failed")
        throw error
      }
      const next = page.continuationPosition ?? upper
      const expected = position
      const endTransaction = initial ? timeline.begin("transaction") : undefined
      let committed: Awaited<ReturnType<typeof commitPage>>
      try {
        let folded = false
        let finishes = false
        let leaves = false
        committed = await commitPage(db, () => {
          local.beginPage()
          // Another process can reset the index between two pages. The rest
          // of the history then belongs to the owner of the rebuild.
          const runs = sessionSummaryRebuilds(db)
          leaves = runs && !rebuilds
          if (leaves) return expected
          const current = readSummaryWatermark(db)
          if (current !== expected) return current ?? 0
          for (const event of page.facts) {
            if (!deleted.has(event.sessionId)) foldSummaryEvent(db, local, event)
          }
          if (!updateSummaryWatermark(db, expected, next)) return readSummaryWatermark(db) ?? 0
          folded = true
          finishes = runs && next >= upper
          if (finishes) endSessionSummaryRebuild(db)
          return next
        })
        if (folded) local.keepPage()
        else local.forget()
        if (progress && folded) progress.facts += page.facts.length
        if (finishes) {
          scoped.discard()
          recordEnd(next)
        }
        endTransaction?.("ready", { pages: 1, facts: page.facts.length })
        if (leaves) return
      } catch (error) {
        endTransaction?.("failed")
        throw error
      }
      position = committed.position
      const taskCpu = process.threadCpuUsage(taskCpuStarted)
      DebugLog.record({
        type: "session.summary.page",
        payload: {
          facts: page.facts.length,
          fromPosition: expected,
          throughPosition: position,
          transactionMs: committed.transactionMs,
          lockWaits: committed.lockWaits,
          taskOccupancyMs: performance.now() - taskStarted,
          taskCpuMs: (taskCpu.user + taskCpu.system) / 1000,
        },
      })
      if (cancelled() || position >= upper) break
      const endYield = initial ? timeline.begin("yield") : undefined
      try {
        await betweenPages()
        endYield?.("ready", { yields: 1 })
      } catch (error) {
        endYield?.("failed")
        throw error
      }
    }
    if (cancelled() && position < upper) finishInitial("incomplete")
  }

  function readReady(sessionIds: readonly string[]): SessionSummaryRead | undefined {
    open()
    if (!reader) throw new Error("Session summary reader did not open")
    const readDb = reader
    const end = initial ? timeline.begin("readyRead") : undefined
    try {
      const result = readDb.transaction(() => {
        const throughPosition = readSummaryWatermark(readDb)
        if (throughPosition === undefined) throw new DerivedCacheCorruption("invalid summary watermark")
        const summaries = new Map<string, SessionSummary>()
        for (const sessionId of sessionIds) summaries.set(sessionId, readSessionSummary(readDb, sessionId))
        return { status: "ready" as const, throughPosition, summaries }
      })()
      end?.("ready", { sessions: sessionIds.length })
      finishInitial("ready")
      return result
    } catch (error) {
      end?.("failed")
      if (!isDerivedCacheCorruption(error)) throw error
      const db = open()
      recordReset("damaged", db.transaction(() => resetSessionSummaryIndex(db, { keepsTotals: false })).immediate())
      return undefined
    }
  }

  /** What is known while the tables are rebuilt: the last exact totals of
   *  the sessions folded here, then the last known ones. It waits for no
   *  fold, so it never says that the exact ones are current. */
  function readRebuilding(sessionIds: readonly string[]): SessionSummaryRead {
    open()
    if (!reader) throw new Error("Session summary reader did not open")
    const readDb = reader
    return readDb.transaction(() => {
      const keeps = sessionSummaryRebuilds(readDb)
      const summaries = new Map(sessionIds.flatMap((sessionId) => {
        const summary = scoped.known(sessionId) ?? (keeps ? lastKnownSummary(readDb, sessionId) : undefined)
        return summary ? [[sessionId, summary] as const] : []
      }))
      return { status: "loading" as const, throughPosition: readSummaryWatermark(readDb) ?? 0, summaries }
    })()
  }

  /** The exact totals of these sessions from their own facts, or undefined
   *  once the rebuild ends and the tables answer. */
  async function foldNow(sessionIds: readonly string[]): Promise<SessionSummaryRead | undefined> {
    const summaries = new Map<string, SessionSummary>()
    for (const sessionId of sessionIds) {
      const summary = await scoped.fold(sessionId)
      if (!summary) return undefined
      summaries.set(sessionId, summary)
    }
    finishInitial("ready")
    return { status: "ready", throughPosition: readSummaryWatermark(open()) ?? 0, summaries }
  }

  return {
    scoped,
    replay,
    freshness,
    rebuilding,
    readReady,
    readRebuilding,
    foldNow,
    dispose() {
      finishInitial("incomplete")
      reader?.close()
      writer?.close()
    },
  }
}

function lastKnownSummary(db: Database, sessionId: string): SessionSummary | undefined {
  const last = readLastKnownTotals(db, sessionId)
  if (!last) return undefined
  const { generation, ...totals } = last
  const speed = tokensPerSecond(generation.outputTokens, generation.durationMs)
  return { ...totals, ...(speed === null ? {} : { averageGenerationTokensPerSecond: speed }), updating: true, errors: {} }
}

class DerivedCacheCorruption extends Error {}

function isDerivedCacheCorruption(error: unknown): boolean {
  if (error instanceof DerivedCacheCorruption || error instanceof SyntaxError) return true
  if (!(error instanceof Error)) return false
  if (error.name === "ParseError") return true
  return /database disk image is malformed|database corruption|malformed database schema/i.test(error.message)
}
