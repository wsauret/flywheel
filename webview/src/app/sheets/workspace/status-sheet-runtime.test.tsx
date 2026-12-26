import assert from "node:assert/strict"
import { test } from "node:test"

import { loadBudgetRenderFixture } from "../../../test-support/budget-render-test-loader.js"

test("Status copies current readings through the host without activating their rows", async () => {
  const mounted = (await loadBudgetRenderFixture()).mountStatusBudget()
  try {
    await mounted.settle()
    mounted.copy("ID")
    const roles = mounted.row("Roles")
    assert.ok(roles)
    assert.match(mounted.rolesText(), /Main agent: chat-model/)
    assert.doesNotMatch(mounted.rolesText(), /undefined/)
    mounted.changeModel("next-model")
    assert.equal(mounted.row("Roles"), roles)
    mounted.copy("Roles")
    mounted.copy("Runtime")
    mounted.setHealth({ kind: "faulted", since: 1 })
    mounted.copy("Runtime")
    mounted.copy("Debug")
    assert.deepEqual(mounted.copies, ["session-a", "Main agent: next-model", "answering", "not answering", "flywheel events search --session session-a --errors"])
    assert.equal(mounted.reconnects(), 0)
    assert.deepEqual(mounted.opened, [])
    const click = roles.properties.onClick
    assert.ok(typeof click === "function")
    click()
    assert.deepEqual(mounted.opened, ["models"])
  } finally {
    mounted.dispose()
  }
})

test("Status retains its focused Runtime button and reconnects only while currently eligible", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget()
  try {
    await mounted.settle()
    const row = mounted.runtimeRow()
    assert.ok(row)
    assert.equal(row.tag, "button")
    row.focus()
    const click = row.properties.onClick
    assert.ok(typeof click === "function")
    for (const [health, tone, note, reconnects] of [
      [{ kind: "healthy" }, "ok", /answering/, 0],
      [{ kind: "faulted", since: 1 }, "error", /not answering/, 1],
      [{ kind: "healthy" }, "ok", /answering/, 1],
      [{ kind: "restarting", since: 1, cause: "replacement" }, "warn", /Restarting this project's process/, 1],
      [{ kind: "recovery_failed" }, "error", /Could not restore this project's sessions/, 1],
      [{ kind: "crash_loop", cause: "hub stopped" }, "warn", /The background service keeps stopping soon after it starts/, 1],
    ] as const) {
      mounted.setHealth(health)
      assert.equal(mounted.runtimeRow(), row, health.kind)
      assert.equal(row.ownerDocument.activeElement, row, health.kind)
      assert.equal(mounted.runtimeTone(), tone, health.kind)
      assert.match(mounted.runtimeText(), note, health.kind)
      if (health.kind !== "faulted") {
        assert.match(mounted.runtimeText(), /answering/, health.kind)
        assert.doesNotMatch(mounted.runtimeText(), /not answering/, health.kind)
      }
      assert.equal(row.properties["aria-disabled"], health.kind !== "faulted" || undefined, health.kind)
      click()
      assert.equal(mounted.reconnects(), reconnects, health.kind)
    }
  } finally {
    mounted.dispose()
  }
})

test("Status names one version, the runtime's, because the runtime serves this client", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget()
  try {
    await mounted.settle()
    assert.match(mounted.text(), /VersionFlywheel test/)
    assert.doesNotMatch(mounted.text(), /Client version|Runtime version/)
  } finally {
    mounted.dispose()
  }
})
