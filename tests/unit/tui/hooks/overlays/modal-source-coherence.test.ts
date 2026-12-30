import { expect, test } from "bun:test"

test("startup defers the kernel modal controllers and the Remote surface", async () => {
  // The boundary gate enforces registered views, but not controllers or a module that stops deferring its view.
  const tui = new URL("../../../../../src/tui/", import.meta.url)
  const compiler = new Bun.Transpiler({ loader: "ts" })
  const registry = compiler.scanImports(await Bun.file(new URL("modals/lazy-modal-registry.ts", tui)).text())
  const controllers = registry.filter(({ path }) => path.startsWith("../hooks/overlays/modals/"))
  expect(controllers).toHaveLength(13)
  expect(controllers.filter(({ kind }) => kind !== "dynamic-import")).toEqual([])
  // The Sessions list has no view of its own to register: its code loads with its controller.
  expect(registry.filter(({ path, kind }) => path.startsWith("./session-picker/") && kind !== "dynamic-import")).toEqual([])

  const remote = compiler.scanImports(await Bun.file(new URL("modules/remote/index.ts", tui)).text())
  expect(remote.filter(({ path }) => path.startsWith("./"))).toEqual([{ kind: "dynamic-import", path: "./surface.js" }])
})
