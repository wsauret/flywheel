import { describe, expect, test } from "bun:test"
import type { FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import { createFlywheelAppService } from "../../../../src/orchestration/app-service/app-service.js"
import { createFrontendProjection } from "../../../../src/orchestration/app-service/projections/frontend-projection.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { runRuntimeShutdownBarrier } from "../../../../src/orchestration/app-service/runtime/runtime-shutdown.js"
import { durableRow, managerWithSessions } from "./_frontend-projection-fixtures.js"
import { chatEntry, fakeProjections, fakeSessionStore, runtimeSupervisor } from "./app-service-doubles.js"
import { FIXTURE_EXECUTION_CWD } from "../../../helpers/directories.js"

describe("FlywheelAppService shutdown", () => {
  test("shutdown settles runners before disposing projections once and stops catalog patches", async () => {
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    const manager = managerWithSessions([durableRow("chat-1")])
    const order: string[] = []
    const projection = createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD })
    const projectionWithSpy = { ...projection, dispose: () => { order.push("projection"); projection.dispose() } }
    const projections = fakeProjections()
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: projectionWithSpy,
      bus: createRuntimeUiBus(),
      ...projections,
      roleProjection: { ...projections.roleProjection, dispose: async () => { order.push("roles") } },
      runtimeSupervisor: runtimeSupervisor({ disposeAll: async () => { await Promise.resolve(); order.push("supervisor") } }),
    })

    const events: FrontendEvent[] = []
    service.subscribe((event) => { events.push(event) })
    store.updateChatEntry("chat-1", { description: "pending at shutdown" })

    expect(await runRuntimeShutdownBarrier(service.shutdown)).toEqual({ kind: "settled" })
    expect(order).toEqual(["supervisor", "roles", "projection"])
    store.updateChatEntry("chat-1", { description: "after teardown" })
    await Bun.sleep(1)
    expect(events).toEqual([])
  })

  test("a runner stop that ends unsafely blocks the client-stream teardown", async () => {
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    const manager = managerWithSessions([durableRow("chat-1")])
    const projections = fakeProjections()
    const projection = createFrontendProjection({ sessionStore: store, manager, projectRoot: FIXTURE_EXECUTION_CWD })
    let projectionDisposals = 0
    const service = createFlywheelAppService({
      projectRoot: FIXTURE_EXECUTION_CWD,
      projection: { ...projection, dispose: () => { projectionDisposals += 1 } },
      bus: createRuntimeUiBus(),
      ...projections,
      runtimeSupervisor: runtimeSupervisor({ disposeAll: async () => { throw new Error("runner stop boom") } }),
    })

    const result = await runRuntimeShutdownBarrier(service.shutdown)

    expect(result).toMatchObject({ kind: "blocked", phase: "stop-runners" })
    // A runner that may still write is not a state to tear the client streams down over:
    // every later phase, up to the state release, is left unasked.
    expect(projectionDisposals).toBe(0)
  })
})
