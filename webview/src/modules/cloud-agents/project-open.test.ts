import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"

const fixture: typeof import("../../app/tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../../app/tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }

test("project opening waits for readiness and a fresh enabled selection on each connection", async () => {
  const lanes = fakeLanes()
  let opens = 0
  const connection = fakeRuntimeConnection({ mutations: {
    "cloud_agents.open_project": () => { opens++; throw new Error("connection lost") },
  } }, lanes.client)
  const moduleIds: ModuleId[] = ["cloud-agents"]
  const mounted = fixture.mountAppReadiness({ cold: true, phone: true, connection, moduleIds })
  try {
    await settle()
    assert.equal(opens, 0)
    mounted.publish("usable", "/project")
    await settle()
    assert.equal(opens, 1)
    mounted.publish("usable")
    await settle()
    assert.equal(opens, 1)
    lanes.end()
    lanes.open()
    await settle()
    assert.equal(opens, 1)
    mounted.publish("usable")
    await settle()
    assert.equal(opens, 2)
    moduleIds.length = 0
    mounted.publish("usable")
    lanes.end()
    lanes.open()
    mounted.publish("usable")
    await settle()
    assert.equal(opens, 2)
    moduleIds.push("cloud-agents")
    mounted.publish("usable")
    await settle()
    assert.equal(opens, 3)
  } finally { mounted.dispose() }
  lanes.open()
  await settle()
  assert.equal(opens, 3)
})
