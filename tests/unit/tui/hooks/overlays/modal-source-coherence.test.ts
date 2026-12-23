import { expect, expectTypeOf, test } from "bun:test"
import type { TextEditorPresentation } from "../../../../../src/tui/terminal/keymap/text-entry.js"
import type { LazySessionModal } from "../../../../../src/tui/modals/lazy-modal-registry.js"

expectTypeOf<Parameters<typeof LazySessionModal>[0]>().toMatchTypeOf<{
  filterQuery: string
  inputPresentation: TextEditorPresentation
}>()

test("startup defers the kernel modal controllers and the Remote surface", async () => {
  // The boundary gate enforces registered views, but not controllers or a module that stops deferring its view.
  const tui = new URL("../../../../../src/tui/", import.meta.url)
  const compiler = new Bun.Transpiler({ loader: "ts" })
  const registry = compiler.scanImports(await Bun.file(new URL("modals/lazy-modal-registry.ts", tui)).text())
  const controllers = registry.filter(({ path }) => path.startsWith("../hooks/overlays/modals/"))
  expect(controllers).toHaveLength(11)
  expect(controllers.filter(({ kind }) => kind !== "dynamic-import")).toEqual([])

  const remote = compiler.scanImports(await Bun.file(new URL("modules/remote/index.ts", tui)).text())
  expect(remote.filter(({ path }) => path.startsWith("./"))).toEqual([{ kind: "dynamic-import", path: "./surface.js" }])
})
