import { expect, test } from "bun:test"
import { collectImportSpecifiers } from "../../../scripts/source-imports.js"

const FORBIDDEN = [
  "orchestration/session-store",
  "orchestration/session/manager",
  "infra/substrate/store/event-store-effect",
  "infra/substrate/store/event-store-types",
  "orchestration/app-service/app-service",
  "orchestration/app-service/supervisor/runtime-supervisor",
  "orchestration/workflow-host/lifecycle/controller",
  "orchestration/app-service/projections/runtime-ui-bus",
] as const

test("the TUI render root does not import runtime authorities", async () => {
  for (const file of ["src/tui/shell/app.tsx", "src/tui/shell/terminal/terminal-shell.tsx", "src/tui/shell/terminal/project-shell.tsx", "src/tui/hooks/state/shell-state.ts", "src/tui/hooks/overlays/create-modals.tsx"]) {
    const imports = collectImportSpecifiers(await Bun.file(file).text())
    const violations = imports.filter(({ specifier }) => {
      const target = specifier.replace("@infra/", "infra/").replace(/\.[jt]sx?$/, "")
      return FORBIDDEN.some(path => target.endsWith(`/${path}`) || target === path || target.includes(`/${path}/`))
    })
    expect(violations, file).toEqual([])
  }
})
