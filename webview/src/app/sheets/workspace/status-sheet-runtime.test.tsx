import assert from "node:assert/strict"
import { test } from "node:test"

import { loadBudgetRenderFixture } from "../../../test-support/budget-render-test-loader.js"

test("Status copies current readings through the host without activating their rows", async () => {
  const mounted = (await loadBudgetRenderFixture()).mountStatusBudget()
  try {
    await mounted.settle()
    mounted.copy("ID")
    const roles = mounted.row("Models for other roles")
    assert.ok(roles)
    assert.equal(mounted.row("Roles"), undefined)
    assert.equal(mounted.row("Working directory"), undefined)
    assert.deepEqual(mounted.copiesFor(), ["Copy ID", "Copy Project root", "Copy Version", "Copy Debug"])
    mounted.setCwd("/tmp/project/sub")
    mounted.copy("Working directory")
    mounted.copy("Project root")
    mounted.copy("Version")
    mounted.setHealth({ kind: "faulted", since: 1, cause: "Network unreachable" })
    mounted.copy("Connection")
    mounted.copy("Debug")
    assert.deepEqual(mounted.copies, ["session-a", "/tmp/project/sub", "/tmp/project", "Flywheel test", "Flywheel's background service failed: Network unreachable", "flywheel events search --session session-a --errors"])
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

test("Status retains its Connection reading and reconnects only while currently eligible", async () => {
  const fixture = await loadBudgetRenderFixture()
  const mounted = fixture.mountStatusBudget()
  try {
    await mounted.settle()
    const row = mounted.runtimeRow()
    assert.ok(row)
    assert.equal(row.tag, "div")
    for (const [health, tone, note, reconnects] of [
      [{ kind: "healthy" }, "ok", /Working/, 0],
      [{ kind: "faulted", since: 1 }, "error", /Flywheel stopped answering/, 1],
      [{ kind: "healthy" }, "ok", /Working/, 1],
      [{ kind: "restarting", since: 1, cause: "replacement" }, "warn", /Last cause: replacement/, 1],
      [{ kind: "recovery_failed" }, "error", /could not restore this project's sessions/, 1],
      [{ kind: "recovery_failed", cause: "commands still running" }, "error", /Cause: commands still running/, 1],
      [{ kind: "crash_loop", cause: "hub stopped" }, "warn", /Last cause: hub stopped/, 1],
    ] as const) {
      mounted.setHealth(health)
      assert.equal(mounted.runtimeRow(), row, health.kind)
      assert.equal(mounted.runtimeTone(), tone, health.kind)
      assert.match(mounted.runtimeText(), note, health.kind)
      if (health.kind !== "healthy" && health.kind !== "faulted") {
        mounted.copy("Connection")
        assert.equal("Connection" + mounted.copies.at(-1), mounted.runtimeText())
      }
      const click = mounted.reconnect()?.properties.onClick
      assert.equal(typeof click === "function", health.kind === "faulted")
      if (typeof click === "function") click()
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
