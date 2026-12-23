import type { SessionRow } from "../../../../protocol/runtime/app-service-types.js"
import type { BudgetView } from "../../../../protocol/session/budget-protocol-types.js"
import type { RuntimeBackgroundSummaryResult } from "../../../../protocol/rpc/runtime-protocol-schemas.js"
import type { TotalsWanted } from "../../../session/metadata/catalog/summary-index/session-summary-index.js"

// The summary read contract: the background reads that state session totals,
// and the views that one read states. The summary projection consumes it and
// the background lane serves it, so neither depends on the other.

/** The background reads that state session totals. */
export interface RuntimeSummarySource {
  sessionSummaryImmediate(sessionIds: readonly string[]): Promise<RuntimeBackgroundSummaryResult>
  /** Resolves once every one of the sessions has exact totals. While the
   *  index rebuilds, `now` starts a fold of these sessions alone, so an owner
   *  asks for one at a time, and `rebuilt` waits for the end of the rebuild. */
  waitForTotals(sessionIds: readonly string[], wanted: TotalsWanted): Promise<RuntimeBackgroundSummaryResult>
}

export type ReadySessionRow = Extract<SessionRow, { readonly totalsLoading: false }>

/** A session's totals as one reading states them: loading, or ready with
 *  the session's own average generation speed (ARCH-PROTOCOL-042) when a
 *  measurement exists. */
type SummaryTotals<Row> =
  | { readonly totalsLoading: true }
  | { readonly totalsLoading: false; readonly row: Row; readonly averageGenerationTokensPerSecond?: number }

export type RuntimeSummaryView = SummaryTotals<ReadySessionRow>
export type ReadySummaryView = Extract<RuntimeSummaryView, { readonly totalsLoading: false }>

/** The budget that a session's totals state. Every owner that publishes or
 *  answers a budget builds it here. */
export function budgetViewFromRuntimeSummary(summary: SummaryTotals<Pick<ReadySessionRow, "totalsUpdating" | "totalTokens" | "totalCost" | "totalBilledCost" | "priceUnavailable" | "contextPercent" | "contextPromptTokens" | "compactionTriggerTokens">>): BudgetView {
  if (summary.totalsLoading) return { totalsLoading: true }
  return {
    totalsLoading: false,
    ...(summary.row.totalsUpdating ? { totalsUpdating: true as const } : {}),
    tokens: summary.row.totalTokens,
    cost: summary.row.totalCost,
    billedCost: summary.row.totalBilledCost,
    priceUnavailable: summary.row.priceUnavailable,
    contextPercent: summary.row.contextPercent,
    contextPromptTokens: summary.row.contextPromptTokens,
    ...(summary.row.compactionTriggerTokens === undefined ? {} : { compactionTriggerTokens: summary.row.compactionTriggerTokens }),
    ...(summary.averageGenerationTokensPerSecond === undefined ? {} : { averageGenerationTokensPerSecond: summary.averageGenerationTokensPerSecond }),
  }
}

/** The summary one background read states for a ready row. */
export function readySummaryView(result: RuntimeBackgroundSummaryResult, row: ReadySessionRow): ReadySummaryView {
  const speed = result.generationSpeeds[row.id]
  return { totalsLoading: false, row, ...(speed === undefined ? {} : { averageGenerationTokensPerSecond: speed }) }
}

/** The sessions whose totals one read withholds because their stored facts
 *  are damaged. Only an exact reading states such an error, so these
 *  sessions wait for nothing. */
export function withheldTotals(result: Pick<RuntimeBackgroundSummaryResult, "errors">): ReadonlySet<string> {
  return new Set(result.errors.flatMap((error) => error.scope === "budget" || error.scope === "duration" ? [error.sessionId] : []))
}

/** The budget of each requested session that one background summary read
 *  states, as a detail read states it: none for a session the read does not
 *  list, loading while its totals are not read yet, and none for a session
 *  whose totals the read withholds, whose summary errors say why. */
export function budgetViewsFromSummary(result: RuntimeBackgroundSummaryResult, sessionIds: readonly string[]): { readonly sessionId: string; readonly view: BudgetView | null }[] {
  const rows = new Map(result.rows.map((row) => [row.id, row] as const))
  const withheld = withheldTotals(result)
  return sessionIds.map((sessionId) => {
    const row = rows.get(sessionId)
    if (!row) return { sessionId, view: null }
    if (!row.totalsLoading) return { sessionId, view: budgetViewFromRuntimeSummary(readySummaryView(result, row)) }
    return { sessionId, view: result.totalsLoading && !withheld.has(sessionId) ? { totalsLoading: true } : null }
  })
}
