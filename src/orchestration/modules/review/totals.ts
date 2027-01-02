import { isDeepStrictEqual } from "node:util"
import { Log } from "../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import { durationMs, logCompletion } from "../../../infra/diagnostics/operation-log.js"
import { isInterruptible } from "../../../protocol/client/work/session-controls.js"
import { reviewTotalsDomain, type ReviewResult, type ReviewTotals } from "../../../protocol/modules/review/index.js"
import { sessionDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"

const log = Log.create({ service: "review" })

/** How many sessions are read at once. Each read starts several Git processes. */
const MAX_READS = 2
/** A repository that is gone fails at each turn end. */
const FAILURES_WINDOW_MS = 10 * 60_000

/** Reads one session now. An abort rejects. */
export type TotalsReader = (sessionId: string, signal: AbortSignal) => Promise<ReviewResult<ReviewTotals>>

interface ShownSession {
  /** Null until a read answered. */
  totals: ReviewTotals | null
  reading: boolean
  /** A trigger came during the read, so its answer can be older than the change. */
  again: boolean
}

/** Keeps the size of what each shown chat has to review (PI-INTERACTION-329, ARCH-RUNTIME-113).
 *
 *  A session counts as shown from the first time that a client takes its view, for the life of the service. It is read
 *  then, each time a client takes the view again, when its turn ends, and on `refresh`. Nothing reads on a timer. The
 *  last totals stay through a read and a failed read. While the module is off no read runs, and the triggers wait. */
export function createReviewTotals(services: Pick<ModuleProcessServices, "enabled" | "onFrontendEvent" | "publish">, read: TotalsReader) {
  const shown = new Map<string, ShownSession>()
  // The shown sessions whose read waits for a free one of MAX_READS, or for the module.
  const waiting = new Set<string>()
  // The sessions with a running turn, so that its end is seen once, also when the view is taken during the turn.
  const working = new Set<string>()
  const reads = new Map<AbortController, Promise<void>>()
  const failures = coalesceRepeats<{ readonly kind: string; readonly durationMs: number }>({
    windowMs: FAILURES_WINDOW_MS,
    first: (sessionId, failure) => log.warn("review totals failed", { sessionId, ...failure }),
    repeated: (sessionId, { count, events, windowMs }) => log.warn("review totals failed again", { sessionId, count, kinds: [...new Set(events.map(({ kind }) => kind))], windowMs }),
  })
  let off: (() => void) | undefined
  let disposed = false

  function refresh(sessionId: string): void {
    const session = shown.get(sessionId)
    if (!session) return
    if (session.reading) session.again = true
    else waiting.add(sessionId)
    startWaiting()
  }

  function startWaiting(): void {
    if (disposed || !services.enabled()) return
    for (const sessionId of waiting) {
      if (reads.size >= MAX_READS) return
      waiting.delete(sessionId)
      const session = shown.get(sessionId)
      if (session) start(sessionId, session)
    }
  }

  function start(sessionId: string, session: ShownSession): void {
    const stop = new AbortController()
    session.reading = true
    session.again = false
    reads.set(stop, run(sessionId, session, stop))
  }

  async function run(sessionId: string, session: ShownSession, stop: AbortController): Promise<void> {
    const startedAt = performance.now()
    const result = await read(sessionId, stop.signal)
      .catch((): ReviewResult<ReviewTotals> => ({ ok: false, kind: "failed", error: "Git could not read these changes." }))
    reads.delete(stop)
    session.reading = false
    if (stop.signal.aborted) session.again = true
    else accept(sessionId, session, result, durationMs(startedAt))
    if (session.again) waiting.add(sessionId)
    startWaiting()
  }

  function accept(sessionId: string, session: ShownSession, result: ReviewResult<ReviewTotals>, elapsed: number): void {
    if (!result.ok) {
      failures.observe(sessionId, { kind: result.kind, durationMs: elapsed })
      return
    }
    failures.end(sessionId)
    logCompletion(log, "review totals read", { sessionId }, { durationMs: elapsed, slowMs: 1000 })
    if (isDeepStrictEqual(session.totals, result.value)) return
    session.totals = result.value
    services.publish({ cursor: sessionDomainCursor(reviewTotalsDomain.domain, sessionId), payload: { kind: "review.totals.changed", totals: result.value } })
  }

  return {
    /** Answers the last totals to a client that shows the session, and reads them again. */
    take(sessionId: string): ReviewTotals | null {
      const session = shown.get(sessionId) ?? { totals: null, reading: false, again: false }
      shown.set(sessionId, session)
      refresh(sessionId)
      return session.totals
    },
    /** What the session has to review changed. A session that no client showed is not read. */
    refresh,
    start(): void {
      off = services.onFrontendEvent(event => {
        if (event.type !== "patch") return
        const { cursor, payload } = event.patch
        if (cursor.scope !== "session" || (payload.kind !== "status.updated" && payload.kind !== "status.removed")) return
        if (payload.kind === "status.updated" && isInterruptible(payload.status)) working.add(cursor.sessionId)
        else if (working.delete(cursor.sessionId)) refresh(cursor.sessionId)
      })
    },
    selectionChanged(): void {
      if (services.enabled()) startWaiting()
      else for (const stop of reads.keys()) stop.abort()
    },
    async dispose(): Promise<void> {
      disposed = true
      off?.()
      for (const stop of reads.keys()) stop.abort()
      await Promise.all(reads.values())
      failures.end()
    },
  }
}
