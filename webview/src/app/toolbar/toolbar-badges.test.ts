import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { test } from "node:test"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("toolbar-badges-fixture.ts", import.meta.url))],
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
const { renderToolbarBadges, syntheticBadges }: typeof import("./toolbar-badges-fixture.js") = await importBuiltModule(javascript)

const EMPTY = { papercuts: null, definitionStaleness: null, experiment_view: null, mcp: null, "persistent-mode": null, project_notifications: null, remote: null, "side-question": null, "side-question-request": null, reclaim_storage: null, workflow_detail: null, workflow_view: null, workflow_live: null }

test("a failed badge selector reports its module once without hiding the next badge", () => {
  const { broken, working } = syntheticBadges("development")
  const { html, reports } = renderToolbarBadges([broken, working], EMPTY)
  assert.deepEqual(reports, ["development: badge exploded"])
  assert.match(html, /toolbar-badge-warning/)
  assert.match(html, /aria-label="3 benches"/)
  assert.match(html, /title="3 benches"/)
  assert.match(html, /<span class="toolbar-badge-label">benches<\/span>/)
  assert.equal(html.match(/<span class="toolbar-badge-count">3<\/span>/g)?.length, 1)
})
