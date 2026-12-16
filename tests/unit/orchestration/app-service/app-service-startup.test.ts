import { describe, expect, spyOn, test } from "bun:test"
import { createFlywheelAppService } from "../../../../src/orchestration/app-service/app-service.js"
import { createFrontendProjection } from "../../../../src/orchestration/app-service/projections/frontend-projection.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { chatEntry, fakeManager, fakeProjections, fakeSessionStore, runtimeSupervisor } from "./app-service-doubles.js"

describe("FlywheelAppService startup", () => {
  test("subscribe does not synchronously replay durable session metadata", async () => {
    const fetch = spyOn(globalThis, "fetch")
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    let listMetadataCalls = 0
    const manager = fakeManager({
      listMetadata: async () => {
        listMetadataCalls += 1
        return { sessions: [], errors: [] }
      },
    })
    const service = createFlywheelAppService({
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: "/scratch/flywheel-app-service-startup-test" }),
      projectRoot: "/scratch/flywheel-app-service-startup-test",
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor(),
    })

    const unsubscribe = service.subscribe(() => {})
    try {
      expect(listMetadataCalls).toBe(0)
      await service.query({ type: "snapshot" })
      expect(listMetadataCalls).toBe(1)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      fetch.mockRestore()
    }
  })

})
