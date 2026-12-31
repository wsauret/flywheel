import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"
import { test } from "node:test"
import { importBuiltModule } from "../../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("module-counts-fixture.ts", import.meta.url))],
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
const { renderModuleCounts, syntheticCounts }: typeof import("./module-counts-fixture.js") = await importBuiltModule(javascript)

test("a module that is off shows no count", () => {
  const { working } = syntheticCounts("development")
  assert.doesNotMatch(renderModuleCounts([working], []).html, /Benches/)
  assert.match(renderModuleCounts([working], ["development"]).html, /Benches/)
})

test("a failed count reports its module once without hiding the next count", () => {
  const { broken, working } = syntheticCounts("development")
  const { html, reports } = renderModuleCounts([broken, working])
  assert.deepEqual(reports, ["The development module could not read its count: count exploded"])
  assert.match(html, /<span class="module-count-number">3<\/span> .*Benches/)
})
