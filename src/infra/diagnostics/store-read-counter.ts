import { AsyncLocalStorage } from "node:async_hooks"

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/** The upper bound of each age bucket, youngest first. The last bucket holds every older row. */
export const READ_AGE_LIMITS_MS: readonly number[] = [HOUR_MS, DAY_MS, 2 * DAY_MS, 7 * DAY_MS, 30 * DAY_MS, 90 * DAY_MS, Infinity]

/** The sessions of one window at which its owner takes it early. A session with 25 fact families was measured at about
 *  15 KB of heap, so a window at the limit holds about 15 MB, also when a Worker reads every session of a large store. */
export const READ_WINDOW_SESSION_LIMIT = 1_000

interface ReadTotal {
  rows: number
  /** For content rows, the exact bytes of their texts, which the store holds beside each text. For fact rows, the
   *  length of the stored payload, which is its byte count except for characters outside ASCII. Real history measured
   *  0.1% more bytes, and an exact count makes the counter three times as slow on every read. */
  bytes: number
}

/** The rows of one fact family whose age at the read was below `limitMs` and not below the bucket before. */
interface AgeTotal extends ReadTotal {
  readonly limitMs: number
}

/** What the reads of one session returned, or the reads that name no session. */
export interface ScopeReads {
  /** Each fact family's totals, in the order of `READ_AGE_LIMITS_MS`. */
  readonly families: Map<string, readonly AgeTotal[]>
  /** Stored tool text and content nodes. They have no age, because their table records no time. */
  readonly content: { readonly text: ReadTotal; readonly node: ReadTotal }
  /** The families of the aggregates that held the rows, such as `conversation`. */
  readonly aggregateFamilies: Set<string>
  /** The age limit of the newest fact row, or Infinity when none was younger than the last limit. */
  newestLimitMs: number
}

export interface ReadWindow {
  /** The time since the previous window ended, or since the counter was made. */
  readonly windowMs: number
  readonly sessions: ReadonlyMap<string, ScopeReads>
  readonly workspace: ScopeReads
}

/** The columns of an `event` table row that the counter reads. */
interface CountedRow {
  readonly session_id: string
  readonly aggregate_id: string
  readonly type: string
  readonly timestamp: number
  readonly payload: string
}

/** Counts in memory the rows that a store's read surface returns (ARCH-SUBSTRATE-058). It holds no database handle. */
export interface StoreReadCounter {
  /** `scoped` files each row under its session: the read named an aggregate or a session. */
  facts(rows: readonly CountedRow[], scoped: boolean): void
  /** `bytes` is the size of the row's text, whichever form the store holds. */
  content(sessionId: string, kind: keyof ScopeReads["content"], bytes: number): void
  /** Runs `read` without a count of the fact rows that it reads, for a read that only serves the report of the
   *  counts. Reads that run beside it still count. */
  uncounted<T>(read: () => Promise<T>): Promise<T>
  /** The sessions under which this window files a row. */
  sessionIds(): readonly string[]
  /** Ends the window. Undefined when it is empty; that window then continues. */
  take(): ReadWindow | undefined
  /** Called once in each window, when it reaches `READ_WINDOW_SESSION_LIMIT` sessions. It runs inside the read that
   *  filled the window, so it must only schedule the work that takes the window. */
  onSessionLimit?: (() => void) | undefined
}

function emptyScope(): ScopeReads {
  return { families: new Map(), content: { text: { rows: 0, bytes: 0 }, node: { rows: 0, bytes: 0 } }, aggregateFamilies: new Set(), newestLimitMs: Infinity }
}

function add(total: ReadTotal, bytes: number): void {
  total.rows += 1
  total.bytes += bytes
}

export function createStoreReadCounter(): StoreReadCounter {
  let startedAt = Date.now()
  let sessions = new Map<string, ScopeReads>()
  let workspace = emptyScope()
  const uncounted = new AsyncLocalStorage<true>()

  function sessionScope(sessionId: string): ScopeReads {
    let scope = sessions.get(sessionId)
    if (!scope) {
      sessions.set(sessionId, scope = emptyScope())
      if (sessions.size === READ_WINDOW_SESSION_LIMIT) counter.onSessionLimit?.()
    }
    return scope
  }

  function familyAges(scope: ScopeReads, row: CountedRow): readonly AgeTotal[] {
    let ages = scope.families.get(row.type)
    if (!ages) {
      scope.families.set(row.type, ages = READ_AGE_LIMITS_MS.map((limitMs) => ({ limitMs, rows: 0, bytes: 0 })))
      scope.aggregateFamilies.add(row.aggregate_id.slice(0, row.aggregate_id.indexOf(":")))
    }
    return ages
  }

  const counter: StoreReadCounter = {
    facts(rows, scoped) {
      if (uncounted.getStore()) return
      const now = Date.now()
      let previous: CountedRow | undefined
      let scope = workspace
      let ages: readonly AgeTotal[] = []
      // Neighbors mostly share their session and family, so the maps are read only where one of them changes.
      for (const row of rows) {
        const sessionChanged = scoped && row.session_id !== previous?.session_id
        if (sessionChanged) scope = sessionScope(row.session_id)
        if (sessionChanged || row.type !== previous?.type) ages = familyAges(scope, row)
        previous = row
        for (const age of ages) {
          if (now - row.timestamp >= age.limitMs) continue
          add(age, row.payload.length)
          if (age.limitMs < scope.newestLimitMs) scope.newestLimitMs = age.limitMs
          break
        }
      }
    },
    content: (sessionId, kind, bytes) => add(sessionScope(sessionId).content[kind], bytes),
    uncounted: (read) => uncounted.run(true, read),
    sessionIds: () => [...sessions.keys()],
    take() {
      if (sessions.size === 0 && workspace.families.size === 0) return undefined
      const now = Date.now()
      const window: ReadWindow = { windowMs: now - startedAt, sessions, workspace }
      startedAt = now
      sessions = new Map()
      workspace = emptyScope()
      return window
    },
  }
  return counter
}
