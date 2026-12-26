import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { importBuiltModule } from "./import-built-module.js"
import { loadSolidFixture } from "./solid-transform.js"

import type { McpStatusRow } from "../../../src/protocol/modules/mcp.js"
import type { ActiveModel } from "../client/session/residents/active-model.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("module-rows-fixture.ts", import.meta.url))],
  target: "bun",
  format: "esm",
  plugins: [{
    name: "solid-ssr",
    setup(builder) {
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("ssr"))
    },
  }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const javascript = build.outputs.find((output) => output.kind === "entry-point")
if (javascript === undefined) throw new Error("SSR build produced no JavaScript entry point")
const { renderIntroCard, renderRowHosts }: typeof import("./module-rows-fixture.js") = await importBuiltModule(javascript)

const failedServer: McpStatusRow = { name: "server", status: "failed", toolCount: 0, definitionScope: "global", enabledScope: "global", enabled: true, hasGlobalFallback: false, expected: "reviewed" }

/** One frame whose module views yield a command row, a row with a hint, and a
 *  warning row, with the labels and values those rows carry. */
const FRAME = {
  github_status: null,
  papercuts: { undisposedCount: 10 },
  definitionStaleness: { overrides: [], diagnostics: [], reviewCount: 2 },
  experiment_view: null, mcp: { servers: [failedServer], claudeAiConnectors: false },
  "persistent-mode": null, project_notifications: null, remote: null, "side-question": null, "side-question-request": null, reclaim_storage: null, cloud_agents: null,
  workflow_detail: null, workflow_live: null, workflow_view: null,
}
const ROWS = [
  { label: "papercuts", value: "10 logged" },
  { label: "overrides", value: "2 with upstream updates" },
  { label: "mcp", value: "1 needs attention" },
]

describe("web row hosts", () => {
  test("the intro card omits unloaded rows and shows the backend build only on request", () => {
    const empty = { ...FRAME, papercuts: null, definitionStaleness: null, mcp: null }
    const { html } = renderIntroCard(empty)
    assert.doesNotMatch(html, /1\.0\.0|\(v|papercuts|overrides/)
    assert.match(renderIntroCard(empty, { runtimeVersion: "0.0.10", runtimeBuildId: "3029f1abdeadbeef" }).html, /\(v0\.0\.10\)/)
    assert.match(renderIntroCard(empty, { runtimeVersion: "0.0.10", runtimeBuildId: "3029f1abdeadbeef", showBuild: true }).html, /\(v0\.0\.10 build 3029f1ab\)/)
    assert.match(renderIntroCard(empty, { runtimeVersion: "0.0.10", runtimeBuildId: null, showBuild: true }).html, /\(v0\.0\.10 build unavailable\)/)
  })

  test("the intro card names the effort that the model takes, and says fast after it only while the seat runs fast", () => {
    const seat = { model: "gpt-6", effort: "high" }
    const words = (activeModel: ActiveModel) => renderIntroCard(FRAME, { activeModel }).html.replace(/<[^>]*>/g, "")
    assert.match(words({ ...seat, runsFast: true }), /gpt-6 high fast\/model/)
    assert.match(words(seat), /gpt-6 high\/model/)
    assert.match(words({ model: "plain" }), /plain \/model/)
  })

  test("both hosts render one row description with the same labels, values, and actions", () => {
    const { intro, status } = renderRowHosts(FRAME)
    assert.match(intro, /Flywheel[\s\S]*<dt>papercuts<\/dt>/)
    for (const row of ROWS) {
      assert.ok(intro.includes(`<dt>${row.label}</dt>`), row.label)
      assert.match(status, new RegExp(row.label))
      assert.match(intro, new RegExp(row.value))
      assert.match(status, new RegExp(row.value))
    }
    assert.match(intro, /\/papercuts/)
    assert.match(status, /sheet-row-button/, "the actionable row is a button in the sheet")
    assert.match(intro, /tone-warn/)
    assert.match(status, /tone-warn/)
    assert.match(intro, /ask to review them/)
    assert.match(status, /sheet-row-detail[^>]*>ask to review them/)
  })
})
