import { describe, expect, jest, spyOn, test } from "bun:test"
import { Log } from "../../../../src/infra/diagnostics/log"
import * as loop from "../../../../src/infra/diagnostics/event-loop-lag"
import { createEventProjection } from "../../../../src/infra/substrate/projection/event-projection"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types"
import { inMemoryEventReader } from "../../../helpers/in-memory-event-reader"
import { createProjectStateClient } from "../../../../src/orchestration/app-service/project-state/project-state-client"
import { encodeProjectStateResponseFrame, type ProjectStateResponseFrame } from "../../../../src/orchestration/app-service/project-state/project-state-protocol"

describe("loop probes", () => {
  test("late samples name the units that ran across the gap, summed per unit, and coalesce repeats", async () => {
    let now = 0
    const clock = spyOn(performance, "now").mockImplementation(() => now)
    let cpuMs = 1_000
    const cpuClock = spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: cpuMs * 750, system: cpuMs * 250 }))
    const callbacks: { delay: number; run: () => void }[] = []
    // A real handle, already cleared, stands in for each manually delivered timer.
    const inert = setTimeout(() => {}, 0)
    clearTimeout(inert)
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(globalThis.setTimeout, {
      apply(_target, _receiver, [callback, delay]: Parameters<typeof setTimeout>) {
        callbacks.push({ delay: delay ?? 0, run: () => callback() })
        return inert
      },
    }))
    const warn = spyOn(Log.create({ service: "event-loop-lag" }), "warn").mockImplementation(() => {})
    const debug = spyOn(Log.create({ service: "event-loop-lag" }), "debug").mockImplementation(() => {})
    let unit: ReturnType<typeof spyOn<typeof loop, "probeLoopUnit">> | undefined
    let span: ReturnType<typeof spyOn<typeof loop, "trackLoopSpan">> | undefined
    let sampler: Disposable | undefined
    try {
      const modulePath = "../../../../src/infra/diagnostics/event-loop-lag.ts?stall-attribution-test"
      const { ensureEventLoopLagSampler, probeLoopUnit, trackLoopSpan }: typeof import("../../../../src/infra/diagnostics/event-loop-lag") = await import(modulePath)
      unit = spyOn(loop, "probeLoopUnit").mockImplementation(probeLoopUnit)
      span = spyOn(loop, "trackLoopSpan").mockImplementation(trackLoopSpan)
      sampler = ensureEventLoopLagSampler({ warnOnStallMs: 50 })
      probeLoopUnit("store-subscriber", "before-gap", () => { now = 20 })
      const endEarly = trackLoopSpan("rpc", "early")
      const endExit = trackLoopSpan("worker-exit", "invocation")
      now = 30
      endEarly()
      now = 40
      const endOpen = trackLoopSpan("rpc", "dispatch")
      probeLoopUnit("store-subscriber", "blocking", () => { now = 200 })
      probeLoopUnit("bus-subscriber", "tail", () => { now = 210 })
      probeLoopUnit("store-subscriber", "blocking", () => { now = 215 })
      // A span that ends inside the late interval, before the sampler runs,
      // still names the stall; a span that ended before the gap does not.
      endExit()
      endExit()
      // The loop ran for the whole stall.
      cpuMs += 180
      now = 225
      callbacks.shift()!.run()
      endOpen()
      expect(warn.mock.calls).toEqual([["event loop stalled", {
        lagMs: 175,
        cpuMs: 180,
        recentSlowUnit: "bus-subscriber:tail 10ms",
        inflight: ["worker-exit:invocation+195ms", "rpc:dispatch+185ms"],
        gapUnits: [
          { unit: "store-subscriber:blocking", count: 2, overlapMs: 155 },
          { unit: "bus-subscriber:tail", count: 1, overlapMs: 10 },
        ],
      }]])
      const repeatWindow = callbacks.shift()!
      expect(repeatWindow.delay).toBe(60_000)
      now = 260
      let respond: ((frame: ProjectStateResponseFrame) => boolean) | undefined
      const state = createProjectStateClient({
        send() {},
        onResponse(listener) { respond = listener },
        onClose() {},
        onStored() { return () => {} },
        onSessionChange() { return () => {} },
        close() {},
      })
      const position = state.capturePosition()
      const projection = createEventProjection(asAsyncEventReadSurface(inMemoryEventReader([{
        id: "fact", position: 1, aggregateId: "session:s", seq: 0, type: "test", version: 1,
        timestamp: 0, actor: "test", sessionId: "s", payload: {},
      }])), {
        name: "session-placement",
        initialState: () => ({}),
        reduce: (value) => { now = 450; return value },
      })
      await projection.replay()
      respond!(encodeProjectStateResponseFrame({ id: 1, result: { kind: "position", position: 1 } }))
      await position
      await state.close()
      // The loop waited for the CPU or the disk for almost the whole stall.
      cpuMs += 2
      now = 460
      callbacks.shift()!.run()
      expect(warn.mock.calls).toHaveLength(1)
      expect(debug.mock.calls).toContainEqual(["event loop stall observed", expect.objectContaining({
        lagMs: 185,
        cpuMs: 2,
        inflight: ["project-state:control:position.capture+190ms"],
        gapUnits: [{ unit: "projection-apply:session-placement", count: 1, overlapMs: 175 }],
      })])
      // A unit that only ran after work no probe covered did not cause the
      // stall, however often it is the first to run after one.
      now = 900
      probeLoopUnit("bus-subscriber", "after-gap", () => { now = 901 })
      callbacks.shift()!.run()
      cpuMs += 292
      now = 1400
      probeLoopUnit("bus-subscriber", "after-gap", () => { now = 1401 })
      callbacks.shift()!.run()
      repeatWindow.run()
      expect(warn.mock.calls[1]).toEqual(["event loop stalled again", expect.objectContaining({ count: 3, maxLagMs: 450, cpuShare: 0.25, topUnit: "projection-apply:session-placement", unattributed: 2 })])
    } finally {
      sampler?.[Symbol.dispose]()
      unit?.mockRestore()
      span?.mockRestore()
      debug.mockRestore()
      warn.mockRestore()
      timers.mockRestore()
      cpuClock.mockRestore()
      clock.mockRestore()
    }
  })

  test("the sampler runs until its last hold is released, and a later hold starts it again", () => {
    jest.useFakeTimers()
    try {
      const first = loop.ensureEventLoopLagSampler()
      const second = loop.ensureEventLoopLagSampler()
      first[Symbol.dispose]()
      first[Symbol.dispose]()
      jest.advanceTimersByTime(200)
      expect(jest.getTimerCount()).toBe(1)
      second[Symbol.dispose]()
      expect(jest.getTimerCount()).toBe(0)
      const later = loop.ensureEventLoopLagSampler()
      jest.advanceTimersByTime(200)
      expect(jest.getTimerCount()).toBe(1)
      later[Symbol.dispose]()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  test("probeLoopUnit rethrows and does not swallow", async () => {
    const { probeLoopUnit } = await import("../../../../src/infra/diagnostics/event-loop-lag")
    expect(() => probeLoopUnit("test", "throws", () => { throw new Error("boom") })).toThrow("boom")
  })

})
