import { fileURLToPath } from "node:url"
import { loadSolidFixture } from "../../test-support/solid-transform.js"
import { importBuiltModule } from "../../test-support/import-built-module.js"

/** Compiles the module's mounts with the client's browser Solid exports and a memory host. */
export async function loadActivityFixture(): Promise<typeof import("./activity-fixture.js")> {
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("activity-fixture.tsx", import.meta.url))],
    target: "bun", conditions: ["browser"], format: "esm",
    plugins: [{ name: "workflow-menu-memory-host", setup(builder) {
      builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
      builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
    } }],
  })
  if (!build.success) throw new Error(build.logs.map(String).join("\n"))
  const output = build.outputs.find(candidate => candidate.kind === "entry-point")
  if (!output) throw new Error("Activity fixture build produced no JavaScript")
  return await importBuiltModule(output)
}
