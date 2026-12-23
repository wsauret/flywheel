import { createComponent } from "solid-js"
import { renderToString } from "solid-js/web"

import type { ModuleId } from "../../../../../src/protocol/runtime/module-ids.js"
import type { WebModule } from "../../../web-module.js"
import { ClientContext } from "../../client-context.js"
import { fakeClient } from "../../client-context-fixture.js"
import { ModuleCounts } from "./module-counts.js"

/** The counts of `modules` over the idle frame. */
export function renderModuleCounts(modules: readonly WebModule[]) {
  const reports: string[] = []
  const client = fakeClient({ modules, report: (_severity, message) => { reports.push(message) } })
  const html = renderToString(() => createComponent(ClientContext.Provider, { value: client, get children() { return createComponent(ModuleCounts, {}) } }))
  return { html, reports }
}

/** A module no host names, under the id the test chooses: one count from a constant reading, and one whose selector throws. */
export function syntheticCounts(id: ModuleId) {
  return {
    working: { id, count: () => ({ id: "bench", label: "Benches", count: 3, action: { kind: "surface", id: "bench-board" } }) } satisfies WebModule,
    broken: { id, count: () => { throw new Error("count exploded") } } satisfies WebModule,
  }
}
