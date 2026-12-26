import { describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { numberChunks, packagesNamedIn, reproducibleTar } from "../../../scripts/build-tool-host.js"
import { readBundle, TOOL_HOST_ARCHIVE, TOOL_HOST_MANIFEST } from "../../../src/orchestration/modules/cloud-agents/connection/tool-host-bundle.js"
import { temporaryDirectories } from "../../helpers/directories.js"

const directory = temporaryDirectories()
const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)

describe("the archive of the tool host", () => {
  it("has the same bytes for the same files in any order, and holds them", async () => {
    const files = [{ path: "main.js", bytes: bytes("a") }, { path: "native/linux-arm64/x.wasm", bytes: bytes("b".repeat(600)) }]
    const tar = reproducibleTar(files)
    expect(reproducibleTar(files.toReversed())).toEqual(tar)
    const held = await new Bun.Archive(Uint8Array.from(tar)).files()
    expect(await Promise.all([...held].map(async ([path, file]) => [path, (await file.text()).length]))).toEqual([["main.js", 1], ["native/linux-arm64/x.wasm", 600]])
  })

  it("names its scripts by their place in the program, because the bundler names them by the place of the source", () => {
    const built = (names: readonly [string, string]) => numberChunks(new Map([
      ["main.js", `import("./chunk-${names[1]}.js"); import("./chunk-${names[0]}.js")`], ["worker.js", `import "./chunk-${names[0]}.js"`],
      [`chunk-${names[0]}.js`, "shared"], [`chunk-${names[1]}.js`, `export * from "./chunk-${names[0]}.js"`],
    ]), ["main.js", "worker.js"])
    const here = built(["aaaaaaaa", "zzzzzzzz"])
    expect(here).toEqual(built(["zz111111", "aa000000"]))
    expect(here.get("chunk-2.js")).toBe('export * from "./chunk-3.js"')
  })

  it("names each package that a machine would install from the network", () => {
    expect(packagesNamedIn(`import "./chunk-1.js"; import { x } from "node:fs"; import { dlopen } from "bun:ffi"; await import("sharp"); require("@img/sharp-linux-arm64/sharp.node")`)).toEqual(["sharp", "@img/sharp-linux-arm64/sharp.node"])
  })

  it("is refused when it is not the one that its manifest names", async () => {
    const build = directory("tool-host-")
    const write = async (archive: string): Promise<void> => {
      await Bun.write(join(build, TOOL_HOST_ARCHIVE), archive)
      await Bun.write(join(build, TOOL_HOST_MANIFEST), JSON.stringify({ digest: "0".repeat(16), sha256: createHash("sha256").update("built").digest("hex"), bytes: 5, runtime: "1.4.4" }))
    }
    await write("built")
    expect((await readBundle(build)).path).toBe(join(build, TOOL_HOST_ARCHIVE))
    await write("other")
    await expect(readBundle(build)).rejects.toThrow("is not the file that its manifest names")
  })
})
