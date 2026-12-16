import { tmpdir } from "node:os"
import { expect, spyOn, test } from "bun:test"
import { createFrontendProjection, type SessionChange } from "../../../../src/orchestration/app-service/projections/frontend-projection.js"
import type { RuntimeSummaryView } from "../../../../src/orchestration/app-service/projections/catalog/runtime-summary-read.js"
import type { SessionCatalogRow } from "../../../../src/protocol/runtime/app-service-types.js"
import { chatEntry, durableRow, fakeSessionStore, managerWithSessions } from "./_frontend-projection-fixtures.js"

function readyRow(tokens: number): Extract<SessionCatalogRow, { readonly totalsLoading: false }> {
  return {
    id: "live", kind: "chat", title: "live", lifecycleState: "inactive", notices: [], inputMode: { kind: "chat" },
    lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/workspace", totalsLoading: false,
    totalCost: 2, totalBilledCost: 1, priceUnavailable: false, totalTokens: tokens,
    contextPercent: 44, contextPromptTokens: 55, durationMs: 100,
  }
}

function summaries() {
  const views = new Map<string, RuntimeSummaryView>()
  const listeners = new Set<(ids: readonly string[]) => void>()
  return {
    projection: {
      admit: async () => {},
      view: (id: string) => views.get(id) ?? { totalsLoading: true as const },
      subscribe: (listener: (ids: readonly string[]) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      settled: async () => {}, dispose() {},
    },
    replace(id: string, view: RuntimeSummaryView) { views.set(id, view); for (const listener of listeners) listener([id]) },
  }
}

test("the catalog snapshot skips stat reads and replaces loading totals when the summary settles", async () => {
  const manager = managerWithSessions([durableRow("live")])
  const reads = spyOn(manager, "listForIds")
  const summary = summaries()
  const projection = createFrontendProjection({ sessionStore: fakeSessionStore(new Map([["live", chatEntry()]])), manager, projectRoot: tmpdir(), summaries: summary.projection })
  try {
    const snapshot = await projection.snapshot()
    expect(snapshot.rows).toEqual([expect.objectContaining({ id: "live", totalsLoading: true })])
    expect(snapshot.rows[0]?.totalTokens).toBeUndefined()
    expect(reads).not.toHaveBeenCalled()

    const published = Promise.withResolvers<readonly SessionChange[]>()
    projection.subscribe(published.resolve)
    summary.replace("live", { totalsLoading: false, row: readyRow(99) })
    expect(await published.promise).toEqual([{ kind: "updated", row: expect.objectContaining({
      id: "live", totalsLoading: false, totalCost: 2, totalBilledCost: 1, totalTokens: 99, contextPercent: 44, contextPromptTokens: 55, durationMs: 100,
    }) }])
  } finally {
    projection.dispose()
    reads.mockRestore()
  }
})
