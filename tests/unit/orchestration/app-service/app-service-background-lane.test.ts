import { tmpdir } from "node:os"
import { describe, expect, test } from "bun:test"
import { createFlywheelAppService } from "../../../../src/orchestration/app-service/app-service.js"
import { createRuntimeUiBus } from "../../../../src/orchestration/app-service/projections/runtime-ui-bus.js"
import { fakeProjections, runtimeSupervisor } from "./app-service-doubles.js"

function projection() {
  return {
    snapshot: async () => ({ rows: [], activeRuntimeCount: 0, errors: [] }),
    hasLiveSession: () => false, liveCatalogRow: async () => null, catalogRow: async () => null,
    subscribe: () => () => {}, dispose() {},
  }
}

describe("FlywheelAppService background lane", () => {
  test("detail falls back to background history while budget reads local history", async () => {
    const calls: Array<{ owner: string; sessionId: string }> = []
    const projections = fakeProjections()
    const service = createFlywheelAppService({
      ...projections, projectRoot: tmpdir(), projection: projection(),
      bus: createRuntimeUiBus(), runtimeSupervisor: runtimeSupervisor(),
      historyProjection: {
        ...projections.historyProjection,
        sessionDetail: async (sessionId: string) => { calls.push({ owner: "local", sessionId }); return { view: null } },
      },
      backgroundLane: {
        ...projections.backgroundLane,
        sessionDetail: async ({ sessionId }) => { calls.push({ owner: "background", sessionId }); return { view: null } },
      },
    })
    await service.query({ type: "sessionDetail", sessionId: "s1" })
    await service.query({ type: "budgetSnapshot", sessionIds: ["s1"] })
    // Held detail is the account publisher's alone, so an executor reads none.
    await expect(service.query({ type: "sessionDetailSnapshot", sessionIds: ["s1"] })).rejects.toThrow("held through the account service")
    expect(calls).toEqual([
      { owner: "local", sessionId: "s1" }, { owner: "background", sessionId: "s1" }, { owner: "local", sessionId: "s1" },
    ])
  })

  test("the foreground snapshot leaves the lane idle until explicit warm starts it once", async () => {
    let summaryReads = 0
    let starts = 0
    let snapshots = 0
    const projections = fakeProjections()
    const service = createFlywheelAppService({
      ...projections, projectRoot: tmpdir(), projection: projection(),
      bus: createRuntimeUiBus(), runtimeSupervisor: runtimeSupervisor(),
      backgroundLane: {
        ...projections.backgroundLane,
        start: () => { starts++ },
        sessionSummaryImmediate: async () => { summaryReads++; return projections.backgroundLane.sessionSummaryImmediate() },
        snapshot: async () => { snapshots++; return projections.backgroundLane.snapshot() },
      },
    })

    await service.query({ type: "snapshot" })
    expect({ starts, summaryReads, snapshots }).toEqual({ starts: 0, summaryReads: 0, snapshots: 0 })

    await service.dispatch({ type: "background.warm" })
    await service.dispatch({ type: "background.warm" })
    expect({ starts, snapshots }).toEqual({ starts: 1, snapshots: 0 })
  })

  test("a failed warm remains retryable", async () => {
    let attempts = 0
    const service = createFlywheelAppService({
      ...fakeProjections(), projectRoot: tmpdir(), projection: projection(),
      bus: createRuntimeUiBus(),
      runtimeSupervisor: runtimeSupervisor({ warmChatRunner: async () => { if (++attempts === 1) throw new Error("failed") } }),
    })

    await expect(service.dispatch({ type: "background.warm" })).rejects.toThrow("failed")
    await service.dispatch({ type: "background.warm" })
    expect(attempts).toBe(2)
  })
})
