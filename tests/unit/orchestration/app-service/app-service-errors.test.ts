import { describe, expect, test } from "bun:test"
import { createFlywheelAppService } from "../../../../src/orchestration/app-service/app-service.js"
import { createFrontendProjection } from "../../../../src/orchestration/app-service/projections/frontend-projection.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { chatEntry, fakeManager, fakeProjections, fakeSessionStore, runtimeSupervisor } from "./app-service-doubles.js"

describe("FlywheelAppService errors-as-values at the command boundary", () => {
  test("session.send surfaces the supervisor's real failure reason as the command error", async () => {
    const store = fakeSessionStore(new Map([["chat-1", chatEntry()]]))
    const manager = fakeManager()
    const service = createFlywheelAppService({
      projectRoot: "/workspace",
      projection: createFrontendProjection({ sessionStore: store, manager, projectRoot: "/workspace" }),
      bus: createRuntimeUiBus(),
      ...fakeProjections(),
      runtimeSupervisor: runtimeSupervisor({
        sendChat: async () => ({ ok: false, reason: "Chat message could not be saved: disk write failed" }),
      }),
    })

    // The handler renders the carried reason verbatim rather than reconstructing
    // a generic "Unable to send message" string -- a disk-write failure and a
    // missing session stay distinguishable to the TUI.
    await expect(service.dispatch({ type: "session.send", sessionId: "chat-1", input: "hi" }))
      .resolves.toEqual({ ok: false, error: "Chat message could not be saved: disk write failed" })
  })
})
