import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot } from "solid-js"

import type { RuntimeAuthStatusSnapshotResult } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { FrontendEvent, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeSessionViewsResult } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import type { BudgetView } from "../../../../../src/protocol/session/budget-protocol-types.js"
import { runtimeQuery } from "../../../../../tests/helpers/runtime-dispatch.js"
import { configView, modulesView } from "../../../../../tests/helpers/runtime-views.js"
import { createWorkspace } from "../../../client/session/client-workspace.js"
import { selectionConnection } from "../../../client/session/navigation/session-selection-fixture.js"
import { createViewProjection } from "../../../client/session/view-state.js"
import { fakeClientActions } from "../../client-context-fixture.js"
import { createHeaderRows } from "./header-rows.js"

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve) })

test("the header of a closed chat shows its row's recorded readings until each live one arrives", async () => {
  const base = selectionConnection()
  const catalog = await base.query({ type: "snapshot" })
  const recorded = catalog.rows.map((row): SessionCatalogRow => ({
    ...row, totalsLoading: false, totalCost: 3, totalBilledCost: 1, priceUnavailable: false,
    totalTokens: 700, contextPercent: 7, contextPromptTokens: 70, durationMs: 5000,
  }))
  const listeners = new Set<(event: FrontendEvent) => void>()
  const login = Promise.withResolvers<RuntimeAuthStatusSnapshotResult>()
  const live = Promise.withResolvers<RuntimeSessionViewsResult<BudgetView>>()
  const query = runtimeQuery({
    snapshot: () => ({ ...catalog, rows: recorded }),
    moduleSnapshot: () => ({ snapshotPosition: 0, capabilities: modulesView() }),
    configSnapshot: () => ({ snapshotPosition: 0, config: configView({
      proactiveCompactionThreshold: 1000, header: ["context", "money-spent", "subscription-value", "time", "token-speed"],
    }) }),
    authStatusSnapshot: (request) => request.scope.kind === "session" ? login.promise : base.query(request),
    budgetSnapshot: () => live.promise,
  }, base.query)
  const connection: RuntimeConnection = {
    ...base, query,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const session = createWorkspace({ connection }).openView()
  const frame = createViewProjection()
  const header = () => createRoot((dispose) => {
    const { rows } = createHeaderRows({ state: () => frame(session), actions: fakeClientActions({}, session, connection) })
    const texts = rows().chosen.map(({ parts }) => parts.map(({ text }) => text).join(" "))
    dispose()
    return texts
  })
  try {
    await settle()
    assert.equal(session.sessionId, "cold-chat")
    assert.deepEqual(header(), ["7% ctx", "$1.00", "~$2.00", "05s", ""])
    for (const row of recorded) for (const listener of listeners) listener({ type: "patch", patch: {
      cursor: { scope: "session", domain: "session", sessionId: row.id }, position: 1, prevPosition: 0,
      payload: { kind: "session.updated", row: { ...row, lifecycleState: "active" } },
    } })
    assert.deepEqual(header(), ["7% ctx", "$1.00", "~$2.00", "05s", ""], "a runner's row arrives before its status")
    live.resolve({ snapshotPosition: 1, views: [{ sessionId: "cold-chat", view: {
      totalsLoading: false, tokens: 800, contextPromptTokens: 400, cost: 1.25, billedCost: 0.5, priceUnavailable: false, contextPercent: 10, averageGenerationTokensPerSecond: 20,
    } }] })
    await settle()
    assert.deepEqual(header(), ["40% ctx", "$0.50", "~$0.75", "05s", "20 tok/s"])
  } finally { session.workspace.dispose() }
})
