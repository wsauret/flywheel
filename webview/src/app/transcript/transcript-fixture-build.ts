import { importBuiltModule } from "../../test-support/import-built-module.js"
import { transformSolidFixture } from "../../test-support/solid-transform.js"

/** Compiles the fixture at `path`, which mounts the production transcript, over the memory host and imports it. */
export async function loadTranscriptFixture(path: string) {
  const build = await Bun.build({
    entrypoints: [path],
    target: "bun",
    conditions: ["browser"],
    format: "esm",
    plugins: [{
      name: "reactive-solid-with-memory-host",
      setup(builder) {
        // Focus trapping belongs to the browser host, not render ownership.
        builder.onLoad({ filter: /[\\/]focus-trap\.ts$/ }, () => ({
          contents: "export function trapFocus() {}",
          loader: "js",
        }))
        builder.onResolve({ filter: /\/markdown\.ts$/ }, () => ({
          path: new URL("blocks/text/markdown.ts", import.meta.url).href,
          external: true,
        }))
        builder.onLoad({ filter: /\.tsx$/ }, async ({ path: source }) => {
          const text = (await Bun.file(source).text()).replace(/"(\.\.?\/)+([\w-]+\/)*markdown\.js"/g, JSON.stringify(new URL("blocks/text/markdown.ts", import.meta.url).href))
          return { contents: await transformSolidFixture(text, source, "memory-host"), loader: "js" }
        })
      },
    }],
  })
  if (!build.success) throw new Error(build.logs.map(String).join("\n"))
  const javascript = build.outputs.find((output) => output.kind === "entry-point")
  if (!javascript) throw new Error("Reactive fixture build produced no JavaScript")
  return importBuiltModule(javascript)
}
