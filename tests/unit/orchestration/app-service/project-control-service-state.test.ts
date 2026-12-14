/**
 * The account service's report about itself, as a project serves it. The
 * report is account-wide, so the project's control facade answers it in the
 * snapshot from the account's one value and publishes each report it hears
 * on the `service` workspace domain (ARCH-PROTOCOL-025).
 */

import { expect, test } from "bun:test"
import { join } from "node:path"
import { createServiceFont } from "../../../../src/orchestration/app-service/account/installation/service-font.js"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { fakeOwnedCommandRunner } from "../../../helpers/owned-command-fake.js"
import { createProjectControlClient } from "../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import type { FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import { recordingAccountService } from "../../../helpers/account-service-state.js"
import { fixture, privateExecutor } from "./_project-control-client-fixture.js"

const temporaryDirectory = temporaryDirectories()

test("a client checks and installs the serving account's bundled font without a project executor", async () => {
  const accountHome = temporaryDirectory("font-service-")
  const options = { accountHome, userDataRoot: join(accountHome, ".flywheel"), platform: "win32" as const, env: { WINDIR: join(accountHome, "Windows") } }
  const runner = fakeOwnedCommandRunner()
  const unexpected = () => { throw new Error("Font request reached the project executor") }
  const f = fixture({ ...privateExecutor().client, query: unexpected, dispatch: unexpected })
  const open = (sourceDir?: string) => createProjectControlClient({ ...f.options, service: {
    ...f.options.service, ...createServiceFont({ ...options, ...(sourceDir ? { sourceDir } : {}) }, runner),
  } })
  const unavailable = open(accountHome)
  try {
    expect(await unavailable.query({ type: "fontStatus" })).toEqual({ installed: false, installable: false, message: expect.stringContaining("not found") })
    expect(await unavailable.dispatch({ type: "font.install" })).toEqual({ ok: false, error: expect.stringContaining("not found") })
    expect(runner.calls).toHaveLength(0)
  } finally {
    await unavailable.close()
  }
  const client = open()
  try {
    expect(await client.query({ type: "fontStatus" })).toEqual({ installed: false, installable: true, message: expect.stringContaining("/font install") })
    expect(await client.dispatch({ type: "font.install" })).toEqual({ ok: true, message: expect.stringContaining("Installed Monaspace Argon") })
    expect((await client.query({ type: "fontStatus" })).installed).toBe(true)
    expect(runner.calls).toHaveLength(4)
  } finally {
    await client.close()
  }
})

test("the snapshot answers the account service's report, each report reaches the project's clients, and a closed project stops hearing it", async () => {
  const f = fixture()
  const service = recordingAccountService()
  const bus = createRuntimeUiBus()
  const client = createProjectControlClient({ ...f.options, bus, service: service.port })
  const events: FrontendEvent[] = []
  client.subscribe((event) => events.push(event))
  const crashLoop = { kind: "crash_loop", cause: "the hub stopped" } as const

  expect((await client.query({ type: "snapshot" })).service).toEqual({ kind: "serving" })
  service.report(crashLoop)
  expect((await client.query({ type: "snapshot" })).service).toEqual(crashLoop)
  service.report({ kind: "serving" })
  await bus.drain()
  const published = events.flatMap((event) => event.type === "patch" && event.patch.payload.kind === "service.changed" ? [{ cursor: event.patch.cursor, service: event.patch.payload.service }] : [])
  expect(published).toEqual([
    { cursor: { scope: "workspace", domain: "service" }, service: crashLoop },
    { cursor: { scope: "workspace", domain: "service" }, service: { kind: "serving" } },
  ])

  await client.close()
  expect(service.listeners.size).toBe(0)
  expect(f.failures).toEqual([])
  await bus.clear()
})

test("a client's restart readiness and restart reach the account service, never the executor", async () => {
  const f = fixture()
  const service = recordingAccountService()
  const client = createProjectControlClient({ ...f.options, service: service.port })

  expect(await client.query({ type: "restartReadiness" })).toEqual({ kind: "ready", serviceStart: "start-1" })
  expect(await client.dispatch({ type: "service.restart" })).toEqual({ ok: true })
  expect(service.restarts).toBe(1)

  const unavailable = { kind: "unavailable", reason: "nothing would start it", serviceStart: "start-1" } as const
  service.setReadiness(unavailable)
  expect(await client.query({ type: "restartReadiness" })).toEqual(unavailable)
  expect(await client.dispatch({ type: "service.restart" })).toEqual({ ok: false, error: "nothing would start it" })
  expect(service.restarts).toBe(1)

  await client.close()
  expect(f.failures).toEqual([])
})
