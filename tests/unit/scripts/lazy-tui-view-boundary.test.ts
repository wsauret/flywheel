import { describe, expect, it } from "bun:test"
import { bypassesLazyTuiViewRegistry, isLazyTuiViewRegistryTarget } from "../../../scripts/lazy-tui-view-boundary.js"

describe("lazy TUI view boundary", () => {
  const registeredTargets = new Set(["src/tui/modals/example-modal.tsx"])
  it("restricts imports of a registered modal to the lazy registry", () => {
    const modal = { sourcePath: "src/tui/hooks/example.ts", targetPath: "src/tui/modals/example-modal.tsx" }
    expect(bypassesLazyTuiViewRegistry({ ...modal, dynamic: true }, registeredTargets)).toBe(true)
    expect(bypassesLazyTuiViewRegistry({ ...modal, dynamic: false }, registeredTargets)).toBe(true)
    expect(bypassesLazyTuiViewRegistry({
      sourcePath: "src/tui/modals/lazy-modal-registry.ts",
      targetPath: "src/tui/modals/example-modal.tsx",
      dynamic: true,
    }, registeredTargets)).toBe(false)
  })

  it("lets a module home defer its own views and nothing else reach them", () => {
    const home = "src/tui/modules/experiments/index.ts"
    const view = "src/tui/modules/experiments/dashboard-modal.tsx"
    expect(isLazyTuiViewRegistryTarget({ sourcePath: home, targetPath: view, dynamic: true })).toBe(true)
    expect(isLazyTuiViewRegistryTarget({ sourcePath: home, targetPath: view, dynamic: false })).toBe(false)
    expect(isLazyTuiViewRegistryTarget({ sourcePath: home, targetPath: "src/tui/modules/other/view.tsx", dynamic: true })).toBe(false)
    const registered = new Set([view])
    expect(bypassesLazyTuiViewRegistry({ sourcePath: home, targetPath: view, dynamic: true }, registered)).toBe(false)
    expect(bypassesLazyTuiViewRegistry({ sourcePath: home, targetPath: "src/tui/modules/experiments/strip.tsx", dynamic: false }, registered)).toBe(false)
    expect(bypassesLazyTuiViewRegistry({ sourcePath: "src/tui/modules.ts", targetPath: home, dynamic: false }, registered)).toBe(false)
    expect(bypassesLazyTuiViewRegistry({ sourcePath: "src/tui/shell/terminal/project-shell.tsx", targetPath: view, dynamic: false }, registered)).toBe(true)
    expect(bypassesLazyTuiViewRegistry({ sourcePath: "src/tui/hooks/example.ts", targetPath: view, dynamic: true }, registered)).toBe(true)
    expect(bypassesLazyTuiViewRegistry({ sourcePath: "src/tui/hooks/example.ts", targetPath: "src/tui/modules/other/view.tsx", dynamic: true }, registered)).toBe(true)
  })

  it("requires registration only for deferred view imports", () => {
    const component = { sourcePath: "src/tui/hooks/example.ts", targetPath: "src/tui/components/unregistered.tsx" }
    expect(bypassesLazyTuiViewRegistry({ ...component, dynamic: true }, registeredTargets)).toBe(true)
    expect(bypassesLazyTuiViewRegistry({ ...component, dynamic: false }, registeredTargets)).toBe(false)
    expect(bypassesLazyTuiViewRegistry({
      sourcePath: "src/tui/shell/launcher.ts",
      targetPath: "src/tui/shell/app.tsx",
      dynamic: true,
    }, registeredTargets)).toBe(false)
  })
})
