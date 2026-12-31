import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { commandCatalogs } from "../../../../tests/helpers/command-catalog.js"

const fixture: typeof import("../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

test("the action of a provider failure notice opens the surface of its command", async () => {
  const failure = { scope: "provider", severity: "error", title: "Provider failure", message: "It failed." } as const
  for (const [actionLabel, actionCommand, opened] of [["Manage credentials", "/auth", /Authentication/], ["Switch models", "/model", /Models/]] as const) {
    const mounted = fixture.mountAppReadiness({ chat: true, notices: [{ ...failure, actionLabel, actionCommand }], ...commandCatalogs()[0] })
    try {
      assert.equal(find(mounted, "sheet"), undefined)
      mounted.elements().find(node => node.properties.class === "notice-action" && mounted.textOf(node) === actionLabel)?.click()
      await settle()
      const sheet = find(mounted, "sheet")
      assert.ok(sheet)
      assert.match(mounted.textOf(sheet), opened)
    } finally { mounted.dispose() }
  }
})
