import assert from "node:assert/strict"
import { test } from "node:test"

import type { RuntimeDefinitionStalenessView } from "../../../../src/protocol/modules/definition-overrides.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const fixture: Promise<typeof import("./status-fixture.js")> = buildMemoryHostFixture(new URL("status-fixture.tsx", import.meta.url))

test("Status asks for the definition files again when it opens, so a file written since the last read shows", async () => {
  const { mountDefinitionStatus } = await fixture
  let report: RuntimeDefinitionStalenessView = { overrides: [], diagnostics: [], reviewCount: 0 }
  const mounted = mountDefinitionStatus(() => report)
  try {
    await mounted.settle()
    report = { ...report, overrides: [{ family: "system-prompt", id: "system-prompt", layer: "user", path: "/home/me/.flywheel/system-prompt.md", status: "current", snapshotAvailable: true }] }
    mounted.open()
    await mounted.settle()
    const row = mounted.row() ?? ""
    assert.match(row, /1 overridden/)
    assert.ok(row.includes("/home/me/.flywheel/system-prompt.md replaces the opening text of subagents, workflow agents, and unattended runs. A session with a person does not use it."), row)
  } finally {
    mounted.dispose()
  }
})
