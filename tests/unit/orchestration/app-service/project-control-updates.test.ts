/**
 * Update state as a project serves it. Updates are account-wide, so the
 * project's control facade answers them from the account's one coordinator
 * and publishes each view the coordinator announces, and nothing about them
 * reaches the project's executor (ARCH-PROTOCOL-043).
 */

import { expect, test } from "bun:test"
import { createProjectControlClient, type ProjectControlExecutor } from "../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import type { FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import type { UpdateStatusView } from "../../../../src/protocol/runtime/update-protocol-types.js"
import { recordingAccountUpdates } from "../../../helpers/account-updates.js"
import { fixture } from "./_project-control-client-fixture.js"

/** An executor that records and refuses everything, so any update traffic
 *  that reaches it fails the case by name. */
function refusingExecutor() {
  const asked: string[] = []
  const client: ProjectControlExecutor = {
    query: async (request) => { asked.push(request.type); throw new Error(`the executor was asked for ${request.type}`) },
    dispatch: async (command) => { asked.push(command.type); throw new Error(`the executor was sent ${command.type}`) },
    hideSession: async () => { asked.push("hide"); throw new Error("the executor was sent a hide") },
    subscribe: () => () => {},
    async close() {},
  }
  return { client, asked }
}

test("update state is the account's: the snapshot, each view, and the auto-install setting never reach the executor", async () => {
  const executor = refusingExecutor()
  const updates = recordingAccountUpdates()
  const bus = createRuntimeUiBus()
  const client = createProjectControlClient({ ...fixture(executor.client).options, bus, updates: updates.port })
  const events: FrontendEvent[] = []
  client.subscribe((event) => events.push(event))

  expect((await client.query({ type: "updateSnapshot" })).update.status).toEqual({ kind: "idle" })
  const installing: UpdateStatusView = { revision: 1, autoInstall: { persisted: true, forcedOff: false, effective: true }, status: { kind: "installing", version: "1.3.0" }, releaseNotice: { version: "1.2.0", message: "Updated to v1.2.0.", url: "https://github.com/wsauret/flywheel/releases" } }
  updates.publish(installing)
  await bus.drain()
  const published = events.flatMap((event) => event.type === "patch" && event.patch.payload.kind === "update.changed" ? [event.patch.payload.update] : [])
  expect(published).toEqual([installing])
  expect((await client.query({ type: "updateSnapshot" })).update).toEqual(installing)
  expect(await client.dispatch({ type: "settings.set_update_auto_install", expected: true, value: false })).toEqual({ ok: true })
  expect(updates.writes).toEqual([false])
  expect(executor.asked).toEqual([])

  // A closed project stops hearing the account, which outlives it, and a
  // setting sent to it after closure never reaches the durable policy.
  await client.close()
  expect(updates.listeners.size).toBe(0)
  await expect(client.dispatch({ type: "settings.set_update_auto_install", expected: false, value: true })).rejects.toThrow(/closed/)
  expect(updates.writes).toEqual([false])
  await bus.clear()
})
