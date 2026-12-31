import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { createBudgetProtocolProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/budget-protocol-projection.js"
import { createRuntimeSummaryProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/runtime-summary-projection.js"
import type { RuntimeSummaryView } from "../../../../../../src/orchestration/app-service/projections/catalog/runtime-summary-read.js"
import { runtimeQueryResultSchema, RuntimeUiPatchPayloadSchema } from "../../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import type { SessionCatalogRow } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { chatEntry, fakeSessionStore } from "../../_frontend-projection-fixtures.js"

function row(tokens: number): Extract<SessionCatalogRow, { readonly totalsLoading: false }> {
  return {
    id: "chat-1", kind: "chat", title: "Chat", lifecycleState: "active", notices: [], inputMode: { kind: "chat" },
    lastUpdated: "2026-01-01T00:00:00.000Z", executionCwd: "/workspace", totalsLoading: false,
    totalCost: 1, totalBilledCost: 0.5, priceUnavailable: false, totalTokens: tokens,
    contextPercent: 20, contextPromptTokens: 200, durationMs: 10,
  }
}

function summaries(initial: RuntimeSummaryView) {
  let current = initial
  const listeners = new Set<(ids: readonly string[]) => void>()
  return {
    projection: {
      admit: async () => {},
      view: () => current,
      subscribe: (listener: (ids: readonly string[]) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      settled: async () => {},
      dispose() {},
    },
    replace(next: RuntimeSummaryView) { current = next; for (const listener of listeners) listener(["chat-1"]) },
  }
}

const flush = () => Bun.sleep(0)

describe("budget protocol projection", () => {
  test("publishes totals and trigger changes, then keeps updating totals after the runner leaves", async () => {
    const entries = new Map([["chat-1", chatEntry()]])
    const store = fakeSessionStore(entries)
    const summary = summaries({ totalsLoading: true })
    const patches: unknown[] = []
    const projection = createBudgetProtocolProjection({
      sessionStore: store,
      summaries: summary.projection,
      publish: (input) => { patches.push(input); return { ...input, position: 1, prevPosition: 0 } },
    })

    expect(await projection.snapshot("chat-1")).toEqual({ totalsLoading: true })
    summary.replace({ totalsLoading: false, row: row(42) })
    await flush()
    const ready = { totalsLoading: false as const, tokens: 42, cost: 1, billedCost: 0.5, priceUnavailable: false, contextPercent: 20, contextPromptTokens: 200 }
    expect(patches).toEqual([expect.objectContaining({ payload: { kind: "budget.updated", budget: ready } })])
    expect(await projection.snapshot("chat-1")).toEqual(ready)
    summary.replace({ totalsLoading: false, row: { ...row(42), compactionTriggerTokens: 850 } })
    await flush()
    const stated = { kind: "budget.updated" as const, budget: { ...ready, compactionTriggerTokens: 850 } }
    expect(patches.slice(1)).toEqual([expect.objectContaining({ payload: stated })])
    expect(Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)(stated)).toEqual(stated)

    entries.delete("chat-1")
    store.emitChange("chat-1")
    await flush()
    expect(patches).toHaveLength(2)
    summary.replace({ totalsLoading: false, row: { ...row(50), compactionTriggerTokens: 850 } })
    await flush()
    expect(patches.slice(2)).toEqual([expect.objectContaining({ payload: { kind: "budget.updated", budget: { ...stated.budget, tokens: 50 } } })])
    projection.dispose()
  })

  test("a snapshot that reads totals before their push still publishes them to the other clients", async () => {
    const summary = summaries({ totalsLoading: true })
    const patches: { readonly payload: unknown }[] = []
    const projection = createBudgetProtocolProjection({
      sessionStore: fakeSessionStore(new Map([["chat-1", chatEntry()]])),
      summaries: summary.projection,
      publish: (input) => { patches.push(input); return { ...input, position: 1, prevPosition: 0 } },
    })
    await projection.snapshot("chat-1")
    const read = projection.snapshot("chat-1")
    summary.replace({ totalsLoading: false, row: row(42) })
    const budget = await read
    expect(patches).toEqual([])
    await flush()
    expect(budget).toMatchObject({ tokens: 42 })
    expect(patches.map((patch) => patch.payload)).toEqual([{ kind: "budget.updated", budget }])
    projection.dispose()
  })

  test("publishes last known totals as updating, and the same numbers again once they are exact", async () => {
    const summary = summaries({ totalsLoading: true })
    const patches: { readonly payload: unknown }[] = []
    const projection = createBudgetProtocolProjection({
      sessionStore: fakeSessionStore(new Map([["chat-1", chatEntry()]])),
      summaries: summary.projection,
      publish: (input) => { patches.push(input); return { ...input, position: 1, prevPosition: 0 } },
    })
    await projection.snapshot("chat-1")
    summary.replace({ totalsLoading: false, row: { ...row(42), totalsUpdating: true } })
    await flush()
    summary.replace({ totalsLoading: false, row: row(42) })
    await flush()
    const exact = { totalsLoading: false, tokens: 42, cost: 1, billedCost: 0.5, priceUnavailable: false, contextPercent: 20, contextPromptTokens: 200 }
    expect(patches.map(({ payload }) => payload)).toEqual([{ kind: "budget.updated", budget: { ...exact, totalsUpdating: true } }, { kind: "budget.updated", budget: exact }])
    projection.dispose()
  })

  // bun test fails the running test on an unhandled rejection.
  test("interrupted and failed snapshots leave totals loading without unhandled rejection until the next admission succeeds", async () => {
    const reads = [new DOMException("Runtime background call interrupted", "AbortError"), new Error("summary index unavailable")]
    const summaryProjection = createRuntimeSummaryProjection({
      background: {
        sessionSummaryImmediate: async () => {
          const failure = reads.shift()
          if (failure) throw failure
          return { rows: [row(10)], errors: [], totalsLoading: false, generationSpeeds: {} }
        },
        waitForTotals: async () => { throw new Error("not used in this fixture") },
      },
      sessionPlacements: { placement: async () => null, observe: () => {} },
      onStored: () => () => {},
    })
    const projection = createBudgetProtocolProjection({
      sessionStore: fakeSessionStore(new Map([["chat-1", chatEntry()]])),
      summaries: summaryProjection,
      publish: (input) => ({ ...input, position: 1, prevPosition: 0 }),
    })
    try {
      expect(await projection.snapshot("chat-1")).toEqual({ totalsLoading: true })
      expect(summaryProjection.view("chat-1")).toEqual({ totalsLoading: true })
      expect(await projection.snapshot("chat-1")).toEqual({ totalsLoading: true })
      await flush()
      expect(reads).toEqual([])
      expect(summaryProjection.view("chat-1")).toEqual({ totalsLoading: true })
      await summaryProjection.admit(["chat-1"])
      expect(summaryProjection.view("chat-1")).toEqual({ totalsLoading: false, row: row(10) })
    } finally {
      projection.dispose()
      summaryProjection.dispose()
    }
  })

  test("strict schemas accept only explicit loading or complete ready budgets", () => {
    const loading = { totalsLoading: true } as const
    const ready = { totalsLoading: false, tokens: 12, cost: 0.25, billedCost: 0.1, priceUnavailable: true, contextPercent: 33, contextPromptTokens: 1000 } as const
    const snapshot = { snapshotPosition: 1, views: [{ sessionId: "s1", view: loading }] }
    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("budgetSnapshot"))(snapshot)).toEqual(snapshot)
    const measured = { ...ready, averageGenerationTokensPerSecond: 18.24 }
    expect(Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "budget.updated", budget: measured })).toEqual({ kind: "budget.updated", budget: measured })
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "budget.updated", budget: { ...ready, averageGenerationTokensPerSecond: "18" } })).toThrow()
    expect(Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "budget.updated", budget: { ...ready, extra: 1 } })).toEqual({ kind: "budget.updated", budget: ready })
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "budget.updated", budget: { totalsLoading: false, tokens: 1 } })).toThrow()
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "budget.updated", budget: { ...ready, totalsLoading: true } }, { onExcessProperty: "error" })).toThrow()
  })
})
