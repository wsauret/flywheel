import type { SessionCatalogRow } from "../../runtime/app-service-types.js"
import type { BudgetView } from "../../session/budget-protocol-types.js"

/** How every client folds a fresh reading of a session's aggregate totals
 *  over the one it holds (PI-INTERACTION-006).
 *
 *  An exact reading is a complete replacement. Two other readings keep the
 *  totals that the client already knows.
 *
 *  A loading reading never erases them. A runtime answers loading only while
 *  it has not yet read a session's totals, such as a runtime that has just
 *  started when a client reattaches to it after a planned replacement. The
 *  totals it reads next replace the kept ones, and totals never go back, so
 *  the kept ones are the last known values, not a partial value shown as
 *  final. A surface marks totals as loading only while no total was ever
 *  known for the session.
 *
 *  An updating reading marks them and does not replace them
 *  (PI-INTERACTION-237). It carries the last totals that the runtime saved
 *  before it began to recalculate. Those can be older or newer than the known
 *  ones, and the reading does not say which, so the numbers on screen stay
 *  and do not go back. The mark stays until an exact reading arrives. A
 *  client that knows no totals takes the reading as it is.
 *
 *  The terminal and the web client both fold through these two functions, so
 *  no surface disagrees about which totals are current. The runtime has a rule
 *  of its own, because it knows whether this build computed what it holds
 *  (`replacesTotals`). */

type ReadyCatalogRow = Extract<SessionCatalogRow, { readonly totalsLoading: false }>

const isExact = (reading: SessionCatalogRow | BudgetView): boolean => !reading.totalsLoading && reading.totalsUpdating !== true

/** The incoming catalog row: its metadata always, and its totals when they
 *  are exact or `prior` knew none. */
export function mergeCatalogRow(prior: SessionCatalogRow | undefined, next: SessionCatalogRow): SessionCatalogRow {
  if (prior === undefined || prior.totalsLoading || isExact(next)) return next
  // The optional totals of `next` go, so none of them joins the known ones.
  const { compactionTriggerTokens: _trigger, diffStats: _diffStats, totalsUpdating, ...metadata } = next
  return { ...metadata, ...knownCatalogTotals(prior), ...(totalsUpdating ?? prior.totalsUpdating ? { totalsUpdating: true } : {}) }
}

/** The incoming budget when it is exact or `prior` knew none, else the known
 *  one with the mark that it needs. */
export function mergeBudgetView(prior: BudgetView | undefined, next: BudgetView): BudgetView {
  if (prior === undefined || prior.totalsLoading || isExact(next)) return next
  return next.totalsUpdating && !prior.totalsUpdating ? { ...prior, totalsUpdating: true } : prior
}

function knownCatalogTotals(row: ReadyCatalogRow): Pick<ReadyCatalogRow, "totalsLoading" | "totalCost" | "totalBilledCost" | "priceUnavailable" | "totalTokens" | "contextPercent" | "contextPromptTokens" | "compactionTriggerTokens" | "durationMs" | "diffStats"> {
  return {
    totalsLoading: false,
    totalCost: row.totalCost,
    totalBilledCost: row.totalBilledCost,
    priceUnavailable: row.priceUnavailable,
    totalTokens: row.totalTokens,
    contextPercent: row.contextPercent,
    contextPromptTokens: row.contextPromptTokens,
    ...(row.compactionTriggerTokens === undefined ? {} : { compactionTriggerTokens: row.compactionTriggerTokens }),
    durationMs: row.durationMs,
    ...(row.diffStats === undefined ? {} : { diffStats: row.diffStats }),
  }
}
