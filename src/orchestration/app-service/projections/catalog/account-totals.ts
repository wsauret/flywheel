import type { RuntimeQuery, RuntimeQueryResult, SessionRow } from "../../../../protocol/runtime/app-service-types.js"
import type { BudgetView } from "../../../../protocol/session/budget-protocol-types.js"
import type { RuntimeSessionDetailView } from "../../../../protocol/session/session-detail-protocol-types.js"
import { replaceCatalogTotals, replacesTotals } from "../../../session/control/session-catalog-row.js"
import { createSessionPlacements } from "../../../session/metadata/catalog/session-metadata-store.js"
import { createRuntimeSummaryProjection, type RuntimeSummaryProjectionDeps } from "./runtime-summary-projection.js"
import { budgetViewFromRuntimeSummary, type ReadySummaryView, type RuntimeSummarySource } from "./runtime-summary-read.js"

/** The account's summary projection of one project, and the one place where
 *  its exact totals meet a reading of another owner, an executor or a read of
 *  the history, on its way to a client (PI-INTERACTION-237). While an index
 *  rebuilds, the account computes the totals of the sessions that clients show
 *  and an executor does not, so the account's exact totals take the place of
 *  last known or loading ones. An exact reading passes as it is. */
export function createAccountTotals(options: {
  readonly projectRoot: string
  readonly state: Parameters<typeof createSessionPlacements>[0] & Pick<RuntimeSummaryProjectionDeps, "onStored">
  readonly history: RuntimeSummarySource
  /** Runs a read of the history once the history may be read. */
  readonly fromHistory: <A>(read: () => Promise<A>) => Promise<A>
  /** The sessions where a person is present. */
  readonly present: () => ReadonlySet<string>
}) {
  const { state, history, fromHistory } = options
  const summaries = createRuntimeSummaryProjection({
    context: { projectRoot: options.projectRoot },
    background: {
      sessionSummaryImmediate: (sessionIds) => fromHistory(() => history.sessionSummaryImmediate(sessionIds)),
      waitForTotals: (sessionIds, wanted) => fromHistory(() => history.waitForTotals(sessionIds, wanted)),
    },
    sessionPlacements: createSessionPlacements(state),
    onStored: state.onStored,
    present: options.present,
  })
  const better = (sessionId: string, reading: SessionRow | BudgetView): ReadySummaryView | undefined => {
    const held = summaries.exact(sessionId)
    return held && !replacesTotals(held.row, reading) ? held : undefined
  }
  const budget = (sessionId: string, reading: BudgetView): BudgetView => {
    const held = better(sessionId, reading)
    return held ? budgetViewFromRuntimeSummary(held) : reading
  }
  const row = <Row extends SessionRow>(reading: Row): Row => {
    const held = better(reading.id, reading)
    return held ? replaceCatalogTotals(reading, held) : reading
  }
  return {
    ...summaries,
    budget,
    row,
    budgets: (result: RuntimeQueryResult<Extract<RuntimeQuery, { readonly type: "budgetSnapshot" }>>): typeof result =>
      ({ ...result, views: result.views.map(({ sessionId, view }) => ({ sessionId, view: view && budget(sessionId, view) })) }),
    // Totals that damage withholds have no budget to replace.
    detail: <View extends RuntimeSessionDetailView>(view: View): View => ({ ...view, budget: view.budget && budget(view.id, view.budget), row: row(view.row) }),
  }
}
