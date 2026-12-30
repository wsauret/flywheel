import { errorDetail, errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { createStartupTimeline } from "../../../../infra/diagnostics/startup-timeline.js"
import type { SessionCatalogError } from "../../../../protocol/runtime/app-service-types.js"
import type { RuntimeBackgroundSummaryResult } from "../../../../protocol/rpc/runtime-protocol-schemas.js"
import type { SessionPlacements } from "../../../session/metadata/catalog/session-metadata-store.js"
import { GENERATION_FACT_TYPE, sessionSummaryFactTypes } from "../../../session/metadata/catalog/summary-index/session-summary-fold.js"
import { isLaunchedDescendantKind } from "../../../session/metadata/catalog/summary-index/session-summary-index-sql.js"
import type { TotalsWanted } from "../../../session/metadata/catalog/summary-index/session-summary-index.js"
import { replacesTotals } from "../../../session/control/session-catalog-row.js"
import { readySummaryView, withheldTotals, type ReadySummaryView, type RuntimeSummarySource, type RuntimeSummaryView } from "./runtime-summary-read.js"
import type { WorkflowPlacements } from "../../../module-contract/module-seams.js"
import { workflowAggregateId } from "../../../../workflows/run/run-facts.js"

/** The catalog error families a summary read states. Each complete summary
 *  replaces them for its session; metadata and workflow errors stay with the
 *  targeted metadata read. */
export const SUMMARY_ERROR_SCOPES: ReadonlySet<SessionCatalogError["scope"]> = new Set(["budget", "duration", "diffStats", "fork"])

export interface RuntimeSummaryProjection {
  /** Admits held summaries through the bounded source-head read. Replay, when
   * needed, continues on the owned background lane after this promise settles.
   * It never rejects, so a caller can start an admission without awaiting it.
   * A read that fails, or that the owner's shutdown interrupts, keeps the held
   * views: the reader records why, and the next admission retries. A
   * subscriber that throws is recorded here and does not stop the others. */
  admit(sessionIds: readonly string[]): Promise<void>
  /** Returns the last complete summary while refresh runs. Until one has
   * arrived, returns the last known totals marked as updating, or loading. Does not wait for the background index. */
  view(sessionId: string): RuntimeSummaryView
  /** Subscribes to complete replacements and immediately reports summaries
   * already ready, so deferred consumers cannot miss settlement. */
  subscribe(listener: (sessionIds: readonly string[]) => void): () => void
  /** Joins only the process-local refresh task. Foreground product paths never use this. */
  settled(): Promise<void>
  dispose(): void
}

export interface RuntimeSummaryProjectionDeps {
  /** Where workflows sit in the tree: usage on a workflow aggregate counts in its parent. */
  readonly workflowPlacements?: WorkflowPlacements
  readonly context?: { readonly projectRoot: string }
  readonly background: RuntimeSummarySource
  /** Where sessions sit in the tree: usage in a counted descendant counts in its ancestors. */
  readonly sessionPlacements: SessionPlacements
  readonly onStored: (listener: (events: readonly StoredFact[]) => void) => () => void
  /** The sessions where a person is present, whose totals `show` gets first. */
  readonly present?: () => ReadonlySet<string>
}

const log = Log.create({ service: "runtime-summary" })

/** Reads what waits, one batch at a time. A session asked for while a batch
 *  runs waits for the next one, so a burst of commits costs at most one more
 *  read. `take` chooses the batch, and `read` contains its own failures. */
function createBatches(take: (waiting: ReadonlySet<string>) => readonly string[], read: (sessionIds: readonly string[]) => Promise<void>) {
  const waiting = new Set<string>()
  let running: Promise<void> | undefined
  async function run(): Promise<void> {
    while (waiting.size > 0) {
      const batch = take(waiting)
      for (const sessionId of batch) waiting.delete(sessionId)
      await read(batch)
    }
    running = undefined
  }
  return {
    add(sessionIds: readonly string[]): void {
      for (const sessionId of sessionIds) waiting.add(sessionId)
      running ??= Promise.resolve().then(run)
    },
    drop: (sessionId: string): void => { waiting.delete(sessionId) },
    clear: (): void => { waiting.clear() },
    running: () => running,
  }
}

const everyOne = (waiting: ReadonlySet<string>): readonly string[] => [...waiting]

/** Coordinates the shared summary index for foreground views. This projection
 * owns only held process-local replacements. It has no timer or durable state. */
export function createRuntimeSummaryProjection(deps: RuntimeSummaryProjectionDeps): RuntimeSummaryProjection & {
  /** The catalog owner's view of summary-owned errors: those of the last
   *  complete summary, empty while none has arrived. */
  errors(sessionId: string): readonly SessionCatalogError[]
  /** The exact totals of a session, once a read stated them. */
  exact(sessionId: string): ReadySummaryView | undefined
  /** A client shows these sessions. Each gets exact totals also while the
   *  index rebuilds, one session at a time: the one where a person is present
   *  first, then the others in the order they were shown. They stay current
   *  with new facts until `hide`. */
  show(sessionIds: readonly string[]): void
  /** No client shows the session any more. */
  hide(sessionId: string): void
  /** Resolves once the held summaries of these sessions state every fact that
   *  was stored before the call, and their subscribers have heard them. It
   *  waits through a replay, so only an owner that reports settled totals uses
   *  it; a view that must answer at once reads `view`. When the read fails, it
   *  rejects with that error, and the held summaries stay as they were. */
  current(sessionIds: readonly string[]): Promise<void>
} {
  const relevantFactTypes: ReadonlySet<string> = new Set(sessionSummaryFactTypes("catalog"))
  const held = new Map<string, RuntimeSummaryView>()
  const heldErrors = new Map<string, readonly SessionCatalogError[]>()
  const listeners = new Set<(sessionIds: readonly string[]) => void>()
  // The sessions that clients show.
  const shown = new Set<string>()
  // When the read of each session's held exact totals began. Reads overlap,
  // and one that began earlier can state older totals.
  const exactSince = new Map<string, number>()
  let readsBegun = 0
  let disposed = false
  const timeline = createStartupTimeline({ owner: "runtime-summary-hydration", stages: ["immediateRead", "totalsWait", "publication"], context: { ...deps.context, pid: String(process.pid) } })
  let initial: { requested: Set<string>; ready: Set<string>; failures: number; requests: number; superseded: number } | undefined
  let initialFinished = false
  const complete = (outcome: "ready" | "incomplete" | "failed") => {
    if (!initial) return
    const end = timeline.begin("publication")
    end(outcome, { requested: initial.requested.size, ready: initial.ready.size, loading: initial.requested.size - initial.ready.size, requests: initial.requests, superseded: initial.superseded, failures: initial.failures })
    timeline.finish(outcome)
    initial = undefined
    initialFinished = true
  }

  const finishInitial = (): void => {
    if (!initial || initial.ready.size !== initial.requested.size) return
    complete("ready")
  }

  const publish = (sessionIds: readonly string[]): void => {
    if (disposed || sessionIds.length === 0) return
    for (const listener of listeners) {
      try {
        listener(sessionIds)
      } catch (error) {
        // A subscriber is a consumer's defect, not a failed summary: the
        // replacement is already held and the other subscribers still hear it.
        log.error("runtime summary subscriber failed", { sessions: sessionIds.length, error: errorMessage(error), errorDetail: errorDetail(error) })
      }
    }
  }

  const exact = (sessionId: string): ReadySummaryView | undefined => {
    const known = held.get(sessionId)
    return known === undefined || known.totalsLoading || known.row.totalsUpdating ? undefined : known
  }
  const hold = (sessionIds: readonly string[]): void => {
    for (const sessionId of sessionIds) if (!held.has(sessionId)) held.set(sessionId, { totalsLoading: true })
  }

  const apply = (result: RuntimeBackgroundSummaryResult, requested: readonly string[], begun: number): void => {
    if (disposed) return
    const rows = new Map(result.rows.map((row) => [row.id, row] as const))
    const withheld = withheldTotals(result)
    const changed: string[] = []
    for (const sessionId of requested) {
      const known = held.get(sessionId)
      const row = rows.get(sessionId)
      if (!known || !row) continue
      if (begun < (exactSince.get(sessionId) ?? 0)) {
        if (initial?.requested.has(sessionId)) initial.superseded++
        continue
      }
      // Damage found by the exact reading takes the last known totals away.
      const damaged = row.totalsLoading && withheld.has(sessionId) && !known.totalsLoading && known.row.totalsUpdating === true
      if (!damaged && !replacesTotals(known.totalsLoading ? known : known.row, row)) continue
      // While a read is loading, an exact row in it can be behind the store,
      // so it fills a gap and never takes the place of another exact one.
      if (result.totalsLoading && exact(sessionId)) continue
      const next: RuntimeSummaryView = row.totalsLoading ? { totalsLoading: true } : readySummaryView(result, row)
      if (!row.totalsLoading && !row.totalsUpdating) {
        if (!result.totalsLoading) exactSince.set(sessionId, begun)
        if (initial?.requested.has(sessionId)) initial.ready.add(sessionId)
      }
      const errors = result.errors.filter((error) => error.sessionId === sessionId && SUMMARY_ERROR_SCOPES.has(error.scope))
      if (JSON.stringify([known, heldErrors.get(sessionId) ?? []]) === JSON.stringify([next, errors])) continue
      held.set(sessionId, next)
      heldErrors.set(sessionId, errors)
      changed.push(sessionId)
    }
    const endPublication = initial ? timeline.begin("publication") : undefined
    publish(changed)
    endPublication?.("ready", { published: changed.length })
    finishInitial()
  }

  /** Reads the totals of these sessions once, publishes what the read
   *  states, and names the sessions that still wait for exact totals. */
  const read = async (stage: "immediateRead" | "totalsWait", sessionIds: readonly string[], ask: () => Promise<RuntimeBackgroundSummaryResult>): Promise<readonly string[]> => {
    const end = initial ? timeline.begin(stage) : undefined
    const begun = ++readsBegun
    let result: RuntimeBackgroundSummaryResult
    try {
      result = await ask()
      end?.("ready", { sessions: sessionIds.length })
    } catch (error) {
      end?.("failed", { sessions: sessionIds.length })
      if (initial) initial.failures++
      throw error
    }
    apply(result, sessionIds, begun)
    if (!result.totalsLoading) return []
    const withheld = withheldTotals(result)
    const waiting = new Set(result.rows.flatMap((row) => row.totalsLoading && withheld.has(row.id) ? [] : [row.id]))
    return sessionIds.filter((sessionId) => waiting.has(sessionId))
  }
  const readImmediate = (sessionIds: readonly string[]) => read("immediateRead", sessionIds, () => deps.background.sessionSummaryImmediate(sessionIds))
  const waitForTotals = (sessionIds: readonly string[], wanted: TotalsWanted) => read("totalsWait", sessionIds, () => deps.background.waitForTotals(sessionIds, wanted))

  // Each of these keeps the held totals when its read fails: the reader
  // recorded why, and the next admission or stored fact asks again.
  const rebuilt = createBatches(everyOne, async (sessionIds) => { await waitForTotals(sessionIds, "rebuilt").catch(() => {}) })
  const refreshed = createBatches(everyOne, async (sessionIds) => { rebuilt.add(await readImmediate(sessionIds).catch(() => [])) })
  // One session at a time. The one in front goes first, but never twice in a
  // row while another waits, so a chat that keeps working holds back no other.
  let lastOpen: string | undefined
  const open = createBatches((waiting) => {
    const present = deps.present?.()
    const others = [...waiting].filter((sessionId) => sessionId !== lastOpen)
    lastOpen = others.find((sessionId) => present?.has(sessionId)) ?? others[0] ?? lastOpen
    return lastOpen === undefined ? [] : [lastOpen]
  }, async (sessionIds) => { await waitForTotals(sessionIds, "now").catch(() => { rebuilt.add(sessionIds) }) })
  const lanes = [refreshed, open, rebuilt]

  const unsubscribeStored = deps.onStored((events) => {
    deps.sessionPlacements.observe(events)
    deps.workflowPlacements?.observe(events)
    const changed = events.filter((event) => relevantFactTypes.has(event.type))
    if (changed.length === 0) return
    void (async () => {
      // A counted child's usage changes every live ancestor's totals, through
      // workflow and subagent intermediates alike. A fork is a chat, so the
      // walk stops there, as the summary index's ancestry does. An ancestor
      // already walked has its own walk, which also ends a cycle.
      const affected = new Set<string>()
      const walked = new Set<string>()
      for (const event of changed) {
        // A generation speed belongs to the agent whose own aggregate holds
        // the stream summary, so the summary changes no other session.
        if (event.type === GENERATION_FACT_TYPE) {
          if (event.aggregateId.startsWith("session:")) affected.add(event.sessionId)
          continue
        }
        const sessionId = event.aggregateId.startsWith("session:") ? event.sessionId
          : event.aggregateId === workflowAggregateId(event.sessionId) ? await deps.workflowPlacements?.parent(event.sessionId)
          : undefined
        if (sessionId === undefined || walked.has(sessionId)) continue
        affected.add(sessionId)
        walked.add(sessionId)
        let session = await deps.sessionPlacements.placement(sessionId)
        while (session && isLaunchedDescendantKind(session.kind)) {
          const parentSessionId = session.launchedFrom?.parentSessionId
          if (parentSessionId === undefined || walked.has(parentSessionId)) break
          affected.add(parentSessionId)
          walked.add(parentSessionId)
          session = await deps.sessionPlacements.placement(parentSessionId)
        }
      }
      if (disposed) return
      if (initial) initial.requests++
      const heldAffected = [...affected].filter((sessionId) => held.has(sessionId))
      open.add(heldAffected.filter((sessionId) => shown.has(sessionId)))
      refreshed.add(heldAffected.filter((sessionId) => !shown.has(sessionId)))
    })().catch(() => {
      // Preserve held totals. The next admission retries.
    })
  })

  const settled = async (): Promise<void> => {
    while (lanes.some((lane) => lane.running())) await Promise.all(lanes.map((lane) => lane.running()))
  }

  return {
    async admit(sessionIds) {
      if (!initial && !initialFinished) {
        initial = { requested: new Set(sessionIds), ready: new Set(), failures: 0, requests: 0, superseded: 0 }
      }
      hold(sessionIds)
      const waiting = await readImmediate(sessionIds).catch(() => [])
      if (disposed || waiting.length === 0) return
      if (initial) initial.requests++
      rebuilt.add(waiting)
    },
    show(sessionIds) {
      hold(sessionIds)
      for (const sessionId of sessionIds) shown.add(sessionId)
      open.add(sessionIds.filter((sessionId) => exact(sessionId) === undefined))
    },
    hide(sessionId) {
      shown.delete(sessionId)
      open.drop(sessionId)
    },
    async current(sessionIds) {
      hold(sessionIds)
      await waitForTotals(sessionIds, "now")
    },
    exact,
    view(sessionId) {
      hold([sessionId])
      return held.get(sessionId) ?? { totalsLoading: true }
    },
    errors(sessionId) {
      return heldErrors.get(sessionId) ?? []
    },
    subscribe(listener) {
      listeners.add(listener)
      const ready = [...held].flatMap(([sessionId, summary]) => summary.totalsLoading ? [] : [sessionId])
      if (ready.length > 0) listener(ready)
      return () => { listeners.delete(listener) }
    },
    settled,
    dispose() {
      if (initial) complete("incomplete")
      else timeline.finish(initialFinished ? "ready" : "incomplete")
      disposed = true
      unsubscribeStored()
      listeners.clear()
      for (const lane of lanes) lane.clear()
      shown.clear()
      held.clear()
      heldErrors.clear()
      exactSince.clear()
    },
  }
}
